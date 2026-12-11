import { Tracer } from '#core/infra/tracer.js';
import notificationRep from '../repository/notificationRep.js';
import {
    DEFAULT_NOTIFICATION_SCOPE,
    NOTIFICATION_CHANNEL,
    NOTIFICATION_EVENT,
    NOTIFICATION_EVENT_META_WITH_SCOPE,
    NOTIFICATION_LEVEL,
    NOTIFICATION_SCOPE_TYPE,
    resolveDefaultNotificationScope
} from '../constants/notificationConst.js';
import { normalizeNotificationLevel, safeSerializeExtra } from '../utils/notificationUtil.js';
import { broadcastSSE, closeSSEClientsByUser } from '#modules/socket/sseStorage.js';
import { closeWSClientsByUser } from '#modules/socket/wsStorage.js';
import { listUserRssFavoritesBySubsIds } from '#modules/anime/service/rssFavoritesService.js';

function safeParseExtra(rawExtra) {
    if (rawExtra === undefined || rawExtra === null) {
        return null;
    }
    if (typeof rawExtra === 'object') {
        return rawExtra;
    }
    if (typeof rawExtra === 'string') {
        const trimmed = rawExtra.trim();
        if (!trimmed) return null;
        try {
            return JSON.parse(trimmed);
        } catch {
            return trimmed;
        }
    }
    return rawExtra;
}

/**
 * 归一化广播与入库的 extra 载荷：自动注入当前上下文 traceId 与标准 level，并执行超长裁剪保护
 * @param {any} rawExtra
 * @returns {Record<string, any>}
 */
export function enrichNotificationExtra(rawExtra) {
    let normalized;
    if (rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra)) {
        normalized = { ...rawExtra };
    } else if (rawExtra !== undefined && rawExtra !== null) {
        normalized = { value: rawExtra };
    } else {
        normalized = {};
    }

    normalized.level = normalizeNotificationLevel(normalized.level ?? NOTIFICATION_LEVEL.INFO);

    const currentTraceId = Tracer?.getTraceId?.();
    if (currentTraceId && currentTraceId !== '-' && !normalized.traceId) {
        normalized.traceId = currentTraceId;
    }

    const serialized = safeSerializeExtra(normalized);
    try {
        return serialized ? JSON.parse(serialized) : normalized;
    } catch {
        return normalized;
    }
}

/**
 * 将数据库通知行格式化为标准推送/查询对象
 * @param {any} row
 */
export function formatNotificationRow(row) {
    const parsedExtra = safeParseExtra(row.extra);
    return {
        id: row.id,
        channel: row.channel || NOTIFICATION_CHANNEL.NOTIFICATION,
        event: row.event || NOTIFICATION_EVENT.MESSAGE,
        title: row.title || null,
        message: row.message || '',
        extra: parsedExtra,
        scopeType: row.scopeType || DEFAULT_NOTIFICATION_SCOPE.TYPE,
        scopeValue: row.scopeValue || DEFAULT_NOTIFICATION_SCOPE.VALUE,
        createTime: row.createTime,
        createBy: row.createBy
    };
}

/**
 * 存储一条频道通知消息
 */
export async function storeNotification(data) {
    if (!data || typeof data !== 'object') {
        return Promise.reject({ msg: 'Invalid notification data.' });
    }
    const { message, event, title, extra } = data;
    const hasMessage = typeof message === 'string' && message.trim().length > 0;
    const hasEvent = typeof event === 'string' && event.trim().length > 0;
    const hasTitle = typeof title === 'string' && title.trim().length > 0;
    const hasExtra = extra !== undefined && extra !== null;

    if (!hasMessage && !hasEvent && !hasTitle && !hasExtra) {
        return Promise.reject({ msg: 'Invalid notification data: at least one of message, event, title, or extra must be provided.' });
    }
    return notificationRep.insertNotification(data);
}

/**
 * 统一发布并按受众模型投递一条通知（默认归口运维权限 `ops:notification:read`）
 * @param {string|{
 *   channel?: string,
 *   event?: string,
 *   title?: string,
 *   message?: string,
 *   extra?: any,
 *   scopeType?: 'permission' | 'user' | 'broadcast',
 *   scopeValue?: string,
 *   createBy?: string
 * }} payload
 * @param {string} [createBy='Server']
 * @returns {Promise<{ lastId: number, createTime: Date }>}
 */
export async function pushNotification(payload, createBy) {
    if (!payload) return Promise.reject({ msg: 'Notification payload cannot be empty.' });

    let logicalChannel = NOTIFICATION_CHANNEL.NOTIFICATION;
    let event = NOTIFICATION_EVENT.MESSAGE;
    let title = null;
    let message = '';
    let extra = null;
    let scopeType = DEFAULT_NOTIFICATION_SCOPE.TYPE;
    let scopeValue = DEFAULT_NOTIFICATION_SCOPE.VALUE;
    let finalCreateBy = createBy;

    if (typeof payload === 'string') {
        message = payload;
        extra = enrichNotificationExtra(null);
        const defaultScope = resolveDefaultNotificationScope(event);
        scopeType = defaultScope.scopeType;
        scopeValue = defaultScope.scopeValue;
        finalCreateBy = finalCreateBy ?? 'Server';
    } else if (typeof payload === 'object' && payload !== null) {
        logicalChannel = payload.channel || NOTIFICATION_CHANNEL.NOTIFICATION;
        event = payload.event || NOTIFICATION_EVENT.MESSAGE;
        title = payload.title || null;
        message = payload.message || '';
        extra = enrichNotificationExtra(payload.extra);
        const defaultScope = resolveDefaultNotificationScope(event);
        scopeType = payload.scopeType || defaultScope.scopeType;
        scopeValue = payload.scopeValue !== undefined && payload.scopeValue !== null && String(payload.scopeValue).trim() !== ''
            ? String(payload.scopeValue).trim()
            : (scopeType === NOTIFICATION_SCOPE_TYPE.BROADCAST ? '*' : defaultScope.scopeValue);
        finalCreateBy = payload.createBy || finalCreateBy || 'Server';
    } else {
        return Promise.reject({ msg: 'Invalid payload type: string or object expected.' });
    }

    const { lastId, createTime } = await storeNotification({
        channel: logicalChannel,
        event,
        title,
        message,
        extra,
        scopeType,
        scopeValue,
        createBy: finalCreateBy
    });

    const broadcastData = {
        id: lastId,
        channel: logicalChannel,
        event,
        title,
        message,
        extra,
        createTime,
        createBy: finalCreateBy
    };

    const targetUid = scopeType === NOTIFICATION_SCOPE_TYPE.USER ? Number(scopeValue) : null;
    await broadcastSSE(NOTIFICATION_CHANNEL.NOTIFICATION, event, broadcastData, {
        eventId: lastId,
        logicalChannel,
        scopeType,
        scopeValue,
        ...(Number.isInteger(targetUid) && targetUid > 0 ? { targetUid } : {})
    });

    return { lastId, createTime };
}

/**
 * 向指定用户定向推送一条个人通知（写库 + SSE 按 uid $O(1)$ 投递）
 * @param {number} uid
 * @param {string|{ channel?: string, event?: string, title?: string, message?: string, extra?: any }} payload
 * @param {string} [createBy='Server']
 */
export async function pushUserNotification(uid, payload, createBy = 'Server') {
    const numUid = Number(uid);
    if (!Number.isInteger(numUid) || numUid <= 0) {
        return Promise.reject({ msg: 'Valid target uid is required.' });
    }
    const base = typeof payload === 'string' ? { message: payload } : { ...(payload || {}) };
    return pushNotification({
        ...base,
        scopeType: NOTIFICATION_SCOPE_TYPE.USER,
        scopeValue: String(numUid)
    }, createBy);
}

/**
 * 向全部已登录用户发布一条全员广播通知
 * @param {string|{ channel?: string, event?: string, title?: string, message?: string, extra?: any }} payload
 * @param {string} [createBy='Server']
 */
export async function pushBroadcastNotification(payload, createBy = 'Server') {
    const base = typeof payload === 'string' ? { message: payload } : { ...(payload || {}) };
    return pushNotification({
        ...base,
        scopeType: NOTIFICATION_SCOPE_TYPE.BROADCAST,
        scopeValue: '*'
    }, createBy);
}

/**
 * 将用户的扁平追番条目按 rssSubsId 聚合为与 `anime-rss-subscribe` 模板对齐的分组结构
 * @param {Array<{ rssSubsId: number|string, name?: string, cover?: string, resultId?: number|string, torrent?: string, title?: string, episode?: string|number }>} userItems
 * @returns {Array<{ id: number, name: string, cover: string, count: number, result: Array<Record<string, any>> }>}
 */
function groupRssItemsForNotification(userItems) {
    const groupedMap = new Map();
    for (const item of userItems) {
        const subId = Number(item?.rssSubsId);
        if (!Number.isInteger(subId) || subId <= 0) continue;
        if (!groupedMap.has(subId)) {
            groupedMap.set(subId, {
                id: subId,
                name: typeof item?.name === 'string' ? item.name.trim() : '',
                cover: typeof item?.cover === 'string' ? item.cover.trim() : '',
                count: 0,
                result: []
            });
        }
        const group = groupedMap.get(subId);
        if (!group.name && typeof item?.name === 'string' && item.name.trim()) {
            group.name = item.name.trim();
        }
        if (!group.cover && typeof item?.cover === 'string' && item.cover.trim()) {
            group.cover = item.cover.trim();
        }
        group.result.push({
            ...(item?.resultId !== undefined && item?.resultId !== null ? { resultId: item.resultId } : {}),
            title: item?.title ?? '',
            torrent: item?.torrent ?? '',
            ...(item?.episode !== undefined && item?.episode !== null ? { episode: item.episode } : {})
        });
        group.count = group.result.length;
    }
    return Array.from(groupedMap.values());
}

/**
 * 追番 RSS 订阅更新通知（写扩散 Fan-out on Write）：
 * 为每位收藏了更新番剧的用户分别写入一条 `scope_type = 'user'` 个人通知并精准投递至其在线 SSE 连接
 * @param {string|Array<{ rssSubsId: number|string, name?: string, cover?: string, resultId?: number|string, torrent?: string, title?: string, episode?: string|number }>} message
 * @param {string} [createBy='Server']
 * @returns {Promise<{ deliveredUsers: number, results: Array<{ uid: number, lastId: number }> }>}
 */
export async function pushRssSubscription(message, createBy = 'Server') {
    let items;
    if (Array.isArray(message)) {
        items = message;
    } else if (typeof message === 'string') {
        try {
            const parsed = JSON.parse(message);
            items = Array.isArray(parsed) ? parsed : [];
        } catch {
            return Promise.reject({ msg: 'Invalid rssSubscription JSON message.' });
        }
    } else {
        return Promise.reject({ msg: 'Invalid rssSubscription message type.' });
    }

    if (items.length === 0) {
        return { deliveredUsers: 0, results: [] };
    }

    const subsIds = Array.from(
        new Set(items.map((it) => Number(it?.rssSubsId)).filter((id) => Number.isInteger(id) && id > 0))
    );
    if (subsIds.length === 0) {
        return { deliveredUsers: 0, results: [] };
    }

    const favorites = await listUserRssFavoritesBySubsIds(subsIds);
    const itemsByUid = new Map();
    for (const fav of favorites) {
        const uid = Number(fav.uid);
        const subId = Number(fav.rssSubscribeId);
        if (!Number.isInteger(uid) || uid <= 0) continue;
        const matched = items.filter((it) => Number(it?.rssSubsId) === subId);
        if (matched.length === 0) continue;
        if (!itemsByUid.has(uid)) {
            itemsByUid.set(uid, []);
        }
        itemsByUid.get(uid).push(...matched);
    }

    const results = [];
    for (const [uid, userItems] of itemsByUid.entries()) {
        const updated = groupRssItemsForNotification(userItems);
        const effectRows = userItems.length;
        const summaryMessage = updated.length === 1 && updated[0].name
            ? `收藏的《${updated[0].name}》更新了 ${effectRows} 集`
            : `收藏的 ${updated.length} 部番剧共更新 ${effectRows} 集`;

        const { lastId } = await pushUserNotification(uid, {
            channel: NOTIFICATION_CHANNEL.RSS_SUBSCRIPTION,
            event: NOTIFICATION_EVENT.ANIME_RSS_SUBSCRIBE,
            title: '追番订阅更新',
            message: summaryMessage,
            extra: {
                action: 'favorite-updated',
                level: NOTIFICATION_LEVEL.INFO,
                effectRows,
                count: effectRows,
                matchedSubsCount: updated.length,
                updated
            }
        }, createBy);
        results.push({ uid, lastId });
    }

    return { deliveredUsers: results.length, results };
}

/**
 * 主动断开匹配的在线实时长连接（SSE 通知流 + 全部已认证 WebSocket 频道，登出/踢设备/改密/降权/禁用/硬删统一调用）
 * @param {{ uid?: number, clientId?: string, deviceId?: string }} filter
 * @returns {number} 实际关闭的连接总数
 */
export function disconnectNotificationStreams({ uid, clientId, deviceId } = {}) {
    const numUid = uid !== undefined && uid !== null ? Number(uid) : null;
    const cleanClientId = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
    const cleanDeviceId = typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : null;
    if (!numUid && !cleanClientId && !cleanDeviceId) return 0;

    const sseClosed = closeSSEClientsByUser({ uid: numUid, clientId: cleanClientId, deviceId: cleanDeviceId });
    const wsClosed = closeWSClientsByUser({ uid: numUid, clientId: cleanClientId, deviceId: cleanDeviceId });
    return sseClosed + wsClosed;
}

/**
 * 获取指定认证用户可访问的历史增量通知列表（SQL 层受众过滤）
 */
export async function getAccessibleNotifications({ uid, permissions, hasWildcard, channels, lastId, limit }) {
    const rows = await notificationRep.selectAccessibleNotifications({
        uid,
        permissions,
        hasWildcard,
        channels,
        lastId,
        limit
    });
    return rows.map(formatNotificationRow);
}

/**
 * 面向运维排查与 MCP 的倒序通知/告警检索接口
 */
export async function queryNotifications(options = {}) {
    const channel = options.channel ?? NOTIFICATION_CHANNEL.NOTIFICATION;
    const event = typeof options.event === 'string' && options.event.trim() ? options.event.trim() : undefined;
    const rawLevels = Array.isArray(options.levels)
        ? options.levels
        : (typeof options.levels === 'string' && options.levels.trim() ? [options.levels] : []);
    const levelSet = new Set(rawLevels.map((lv) => normalizeNotificationLevel(lv)));
    const keyword = typeof options.keyword === 'string' && options.keyword.trim()
        ? options.keyword.trim().toLowerCase()
        : '';
    const traceId = typeof options.traceId === 'string' && options.traceId.trim()
        ? options.traceId.trim()
        : '';

    let sinceTime = null;
    if (options.sinceTime) {
        const parsed = new Date(options.sinceTime);
        if (!Number.isNaN(parsed.getTime())) {
            sinceTime = parsed;
        }
    } else if (options.sinceHours !== undefined && options.sinceHours !== null) {
        const hours = Number(options.sinceHours);
        if (Number.isFinite(hours) && hours > 0) {
            sinceTime = new Date(Date.now() - hours * 60 * 60 * 1000);
        }
    }

    const safeLimit = Math.min(Math.max(1, Number(options.limit) || 20), 100);
    const needsPostFilter = levelSet.size > 0 || Boolean(keyword) || Boolean(traceId);
    const scanLimit = needsPostFilter ? Math.min(Math.max(safeLimit * 10, 200), 1000) : safeLimit;

    const res = await notificationRep.selectRecentNotifications({
        channel,
        event,
        sinceTime,
        limit: scanLimit
    });

    const formatted = (res?.data || []).map((row) => {
        const parsedExtra = safeParseExtra(row.extra);
        const level = parsedExtra && typeof parsedExtra === 'object' && parsedExtra.level
            ? normalizeNotificationLevel(parsedExtra.level)
            : NOTIFICATION_LEVEL.INFO;
        const itemTraceId = parsedExtra && typeof parsedExtra === 'object' && typeof parsedExtra.traceId === 'string'
            ? parsedExtra.traceId
            : null;
        return {
            id: row.id,
            channel: row.channel,
            event: row.event || NOTIFICATION_EVENT.MESSAGE,
            level,
            traceId: itemTraceId,
            title: row.title || null,
            message: row.message || '',
            extra: parsedExtra,
            scopeType: row.scopeType || DEFAULT_NOTIFICATION_SCOPE.TYPE,
            scopeValue: row.scopeValue || DEFAULT_NOTIFICATION_SCOPE.VALUE,
            createBy: row.createBy,
            createTime: row.createTime
        };
    });

    const filtered = formatted.filter((item) => {
        if (levelSet.size > 0 && !levelSet.has(item.level)) {
            return false;
        }
        if (traceId && item.traceId !== traceId) {
            return false;
        }
        if (keyword) {
            const extraText = typeof item.extra === 'string'
                ? item.extra
                : (item.extra ? JSON.stringify(item.extra) : '');
            const haystack = `${item.title || ''}\n${item.message || ''}\n${extraText}`.toLowerCase();
            if (!haystack.includes(keyword)) {
                return false;
            }
        }
        return true;
    });

    const sliced = filtered.slice(0, safeLimit);
    return {
        total: filtered.length,
        returned: sliced.length,
        items: sliced
    };
}

/**
 * 获取全部已注册的通知事件元数据列表（供前端与后续 ops MCP 自省）
 */
export function listNotificationEventMeta() {
    return { events: NOTIFICATION_EVENT_META_WITH_SCOPE };
}
