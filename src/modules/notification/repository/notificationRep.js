import {
    DEFAULT_NOTIFICATION_SCOPE,
    NOTIFICATION_CHANNEL,
    NOTIFICATION_EVENT,
    NOTIFICATION_SCOPE_TYPE,
    resolveDefaultNotificationScope
} from '../constants/notificationConst.js';
import { safeSerializeExtra } from '../utils/notificationUtil.js';

const dbName = 'socket';
const defaultChannel = NOTIFICATION_CHANNEL.DEFAULT;

/**
 * 频道通知消息数据访问仓库 (`socket.db -> channel_notification`)
 */
export default {
    /**
     * 插入一条新的频道通知记录（含多用户受众路由字段）
     * @param {Object} data - 通知数据对象
     * @param {string} [data.channel] - 所属逻辑频道名称（缺省使用默认全局频道 `__default_channel`）
     * @param {string} [data.event] - 事件类型（缺省为 `message`）
     * @param {string} [data.title] - 消息标题摘要
     * @param {string} [data.message] - 通知消息正文
     * @param {string|object} [data.extra] - 附加扩展信息 (自动安全序列化并防超长截断)
     * @param {string} [data.scopeType] - 受众类型 ('permission' | 'user' | 'broadcast')
     * @param {string} [data.scopeValue] - 受众值（权限点 / uid 字符串 / '*'）
     * @param {string} [data.createBy] - 发送者/创建人标识
     * @returns {Promise<{ lastId: number, createTime: Date }>} 插入成功返回自增 ID 与创建时间
     */
    insertNotification: async ({
        channel,
        event,
        title,
        message,
        extra,
        scopeType,
        scopeValue,
        createBy
    }) => {
        const sql = "INSERT INTO channel_notification(channel, event, title, message, extra, scope_type, scope_value, create_by, create_time) VALUES(?,?,?,?,?,?,?,?,?)";
        const createTime = new Date();
        const extraStr = safeSerializeExtra(extra);
        const finalEvent = event || NOTIFICATION_EVENT.MESSAGE;
        const defaultScope = resolveDefaultNotificationScope(finalEvent);
        const finalScopeType = scopeType || defaultScope.scopeType;
        const finalScopeValue = scopeValue !== undefined && scopeValue !== null && String(scopeValue).trim() !== ''
            ? String(scopeValue).trim()
            : (finalScopeType === NOTIFICATION_SCOPE_TYPE.BROADCAST ? '*' : defaultScope.scopeValue);
        const params = [
            channel || defaultChannel,
            finalEvent,
            title || null,
            message || null,
            extraStr,
            finalScopeType,
            finalScopeValue,
            createBy || 'Server',
            createTime
        ];
        return __sqliteDB.insert(sql, params, null, dbName).then(({ lastId }) => ({ lastId, createTime }));
    },

    /**
     * 分页/增量查询指定频道与全局默认频道的历史通知消息（兼容旧版 WebSocket 增量补拉）
     */
    selectNotification: ({ channel, lastId, event }, limit = -1) => {
        let sql = "SELECT id, channel, event, title, message, extra, scope_type AS scopeType, scope_value AS scopeValue, create_by createBy, create_time createTime FROM channel_notification ";
        const params = [];
        sql += "WHERE channel";
        channel ? (sql += ' IN (?,?)', params.push(channel, defaultChannel)) : (sql += '=?', params.push(defaultChannel));
        sql += " AND id>?";
        params.push(lastId);
        if (event) {
            sql += " AND event=?";
            params.push(event);
        }
        sql += " ORDER BY id";
        if (limit > 0) {
            sql = "SELECT * FROM(" + sql;
            sql += " DESC limit 0,?) ORDER BY ID";
            params.push(limit);
        }
        return __sqliteDB.selectAll(sql, params, null, dbName);
    },

    /**
     * 面向 SSE 认证连接的 SQL 层受众过滤增量补拉（先过滤受众再 LIMIT，避免普通用户被运维告警饥饿）
     * @param {{
     *   uid: number,
     *   permissions?: string[],
     *   hasWildcard?: boolean,
     *   channels?: string[] | null,
     *   lastId?: number,
     *   limit?: number
     * }} query
     * @returns {Promise<Array<any>>} 按 id 升序排列的可访问通知列表
     */
    selectAccessibleNotifications: async ({
        uid,
        permissions = [],
        hasWildcard = false,
        channels = null,
        lastId = 0,
        limit = 20
    }) => {
        const safeLastId = Math.max(0, Number(lastId) || 0);
        const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 50);
        const conditions = ['id > ?'];
        const params = [safeLastId];

        const scopeClauses = ['scope_type = ?'];
        params.push(NOTIFICATION_SCOPE_TYPE.BROADCAST);

        const numUid = Number(uid);
        if (Number.isInteger(numUid) && numUid > 0) {
            scopeClauses.push('(scope_type = ? AND scope_value = ?)');
            params.push(NOTIFICATION_SCOPE_TYPE.USER, String(numUid));
        }

        if (hasWildcard) {
            scopeClauses.push('scope_type = ?');
            params.push(NOTIFICATION_SCOPE_TYPE.PERMISSION);
        } else {
            const concretePerms = Array.from(
                new Set((Array.isArray(permissions) ? permissions : []).filter((p) => p && p !== '*'))
            );
            if (concretePerms.length > 0) {
                const placeholders = concretePerms.map(() => '?').join(', ');
                scopeClauses.push(`(scope_type = ? AND scope_value IN (${placeholders}))`);
                params.push(NOTIFICATION_SCOPE_TYPE.PERMISSION, ...concretePerms);
            }
        }

        conditions.push(`(${scopeClauses.join(' OR ')})`);

        if (Array.isArray(channels) && channels.length > 0) {
            const cleanChannels = Array.from(new Set(channels.map((c) => String(c || '').trim()).filter(Boolean)));
            if (cleanChannels.length > 0) {
                const placeholders = cleanChannels.map(() => '?').join(', ');
                conditions.push(`channel IN (${placeholders})`);
                params.push(...cleanChannels);
            }
        }

        const sql = `SELECT id, channel, event, title, message, extra, scope_type AS scopeType, scope_value AS scopeValue, create_by AS createBy, create_time AS createTime FROM channel_notification WHERE ${conditions.join(' AND ')} ORDER BY id DESC LIMIT ?`;
        params.push(safeLimit);

        const res = await __sqliteDB.selectAll(sql, params, null, dbName);
        const rows = Array.isArray(res?.data) ? [...res.data] : [];
        rows.reverse();
        return rows;
    },

    /**
     * 面向运维排查与 MCP 的倒序通知查询（命中 idx_channel_notification_ch_ev_id / idx_channel_notification_ev_id 索引）
     */
    selectRecentNotifications: ({ channel, event, sinceTime, limit = 50 } = {}) => {
        let sql = "SELECT id, channel, event, title, message, extra, scope_type AS scopeType, scope_value AS scopeValue, create_by AS createBy, create_time AS createTime FROM channel_notification";
        const conditions = [];
        const params = [];

        if (channel && channel !== 'all') {
            if (channel === defaultChannel) {
                conditions.push("channel = ?");
                params.push(defaultChannel);
            } else {
                conditions.push("channel IN (?, ?)");
                params.push(channel, defaultChannel);
            }
        }
        if (event) {
            conditions.push("event = ?");
            params.push(event);
        }
        if (sinceTime) {
            conditions.push("create_time >= ?");
            params.push(sinceTime instanceof Date ? sinceTime : new Date(sinceTime));
        }

        if (conditions.length > 0) {
            sql += ` WHERE ${conditions.join(' AND ')}`;
        }
        const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 1000);
        sql += " ORDER BY id DESC LIMIT ?";
        params.push(safeLimit);

        return __sqliteDB.selectAll(sql, params, null, dbName);
    }
};
