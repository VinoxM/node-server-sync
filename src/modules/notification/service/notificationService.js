import notificationRep from '../repository/notificationRep.js';
import {
    NOTIFICATION_CHANNEL,
    NOTIFICATION_EVENT,
    NOTIFICATION_EVENT_META,
    NOTIFICATION_LEVEL
} from '../constants/notificationConst.js';
import { normalizeNotificationLevel } from '../utils/notificationUtil.js';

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
 * 存储/发布一条频道通知消息
 * @param {Object} data - 通知消息载荷
 * @param {string} [data.channel] - 频道名称
 * @param {string} [data.event] - 事件名称
 * @param {string} [data.title] - 消息标题
 * @param {string} [data.message] - 消息文本
 * @param {string|object} [data.extra] - 附加信息
 * @param {string} [data.createBy] - 发送者
 * @returns {Promise<{ lastId: number, createTime: Date }>}
 * @throws {{ msg: string }} 当通知内容均为空时拒绝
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
 * 获取指定频道的增量通知消息列表（供 WebSocket 增量补拉使用）
 * @param {string} [channel] - 频道名称
 * @param {number} lastId - 上次拉取到的最大 ID 游标
 * @param {number} [limit=-1] - 查询条数上限
 * @param {string} [event] - 可选的事件过滤
 * @returns {Promise<Array<{ id: number, channel: string, event: string, title: string, message: string, extra: string, createBy: string, createTime: string }>>} 通知记录列表
 */
export async function getNotification(channel, lastId, limit, event) {
    return notificationRep.selectNotification({ channel, lastId, event }, limit).then(res => res.data);
}

/**
 * 面向运维排查与 MCP 的倒序通知/告警检索接口
 * @param {{
 *   channel?: string,
 *   event?: string,
 *   levels?: string[] | string,
 *   keyword?: string,
 *   traceId?: string,
 *   sinceHours?: number,
 *   sinceTime?: string | Date,
 *   limit?: number
 * }} [options={}]
 * @returns {Promise<{ total: number, returned: number, items: Array<any> }>}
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
    return { events: NOTIFICATION_EVENT_META };
}
