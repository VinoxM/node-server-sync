import { TAILSCALE_DB_NAME } from '../constants/tailscaleConst.js';

/**
 * 归一化审计日志行记录（兼容 libSqlDB 驼峰映射与原始下划线字段）
 * @param {Record<string, any> | null | undefined} row
 */
function mapLogRow(row) {
    if (!row) return null;
    const rawDetail = row.detail ?? null;
    let parsedDetail = null;
    if (typeof rawDetail === 'string' && rawDetail.trim()) {
        try {
            parsedDetail = JSON.parse(rawDetail);
        } catch {
            parsedDetail = rawDetail;
        }
    }
    const rawOffline = row.offlineDays ?? row.offline_days;
    return {
        id: Number(row.id),
        runType: row.runType ?? row.run_type,
        triggerBy: row.triggerBy ?? row.trigger_by,
        action: row.action,
        nodeId: row.nodeId ?? row.node_id ?? null,
        hostname: row.hostname ?? null,
        matchedDevice: row.matchedDevice ?? row.matched_device ?? null,
        offlineDays: rawOffline !== null && rawOffline !== undefined ? Number(rawOffline) : null,
        reason: row.reason ?? null,
        detail: parsedDetail,
        createTime: row.createTime ?? row.create_time
    };
}

/**
 * Tailscale 受管机器清理与演练审计日志仓储 (`tailscale.db -> tailscale_machine_cleanup_log`)
 */
export default {
    /**
     * 写入单条审计日志
     */
    insert: async (record) => {
        const sql = `
            INSERT INTO tailscale_machine_cleanup_log (
                run_type, trigger_by, action, node_id, hostname,
                matched_device, offline_days, reason, detail, create_time
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const detailStr = record.detail !== undefined && record.detail !== null
            ? (typeof record.detail === 'string' ? record.detail : JSON.stringify(record.detail))
            : null;
        const params = [
            record.runType,
            record.triggerBy || 'System',
            record.action,
            record.nodeId ?? null,
            record.hostname ?? null,
            record.matchedDevice ?? null,
            record.offlineDays ?? null,
            record.reason ?? null,
            detailStr,
            record.createTime || new Date().toISOString()
        ];
        return __sqliteDB.insert(sql, params, { print: null }, TAILSCALE_DB_NAME);
    },

    /**
     * 批量写入审计日志
     * @param {Array<Record<string, any>>} records
     */
    insertBatch: async (records) => {
        if (!Array.isArray(records) || records.length === 0) return;
        for (const rec of records) {
            await __sqliteDB.insert(
                `
                    INSERT INTO tailscale_machine_cleanup_log (
                        run_type, trigger_by, action, node_id, hostname,
                        matched_device, offline_days, reason, detail, create_time
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `,
                [
                    rec.runType,
                    rec.triggerBy || 'System',
                    rec.action,
                    rec.nodeId ?? null,
                    rec.hostname ?? null,
                    rec.matchedDevice ?? null,
                    rec.offlineDays ?? null,
                    rec.reason ?? null,
                    rec.detail !== undefined && rec.detail !== null
                        ? (typeof rec.detail === 'string' ? rec.detail : JSON.stringify(rec.detail))
                        : null,
                    rec.createTime || new Date().toISOString()
                ],
                { print: null },
                TAILSCALE_DB_NAME
            );
        }
    },

    /**
     * 分页查询清理与演练审计日志（按时间倒序）
     * @param {{ page?: number, pageSize?: number, runType?: string, action?: string, keyword?: string }} [query={}]
     */
    selectPage: async (query = {}) => {
        const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
        const pageSize = Math.min(100, Math.max(1, Number.parseInt(query.pageSize, 10) || 20));
        const offset = (page - 1) * pageSize;

        const conditions = [];
        const params = [];

        if (typeof query.runType === 'string' && query.runType.trim()) {
            conditions.push('run_type = ?');
            params.push(query.runType.trim());
        }
        if (typeof query.action === 'string' && query.action.trim()) {
            conditions.push('action = ?');
            params.push(query.action.trim());
        }
        if (typeof query.keyword === 'string' && query.keyword.trim()) {
            const like = `%${query.keyword.trim()}%`;
            conditions.push('(hostname LIKE ? OR node_id LIKE ? OR matched_device LIKE ? OR trigger_by LIKE ? OR reason LIKE ?)');
            params.push(like, like, like, like, like);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const countSql = `SELECT COUNT(*) AS total FROM tailscale_machine_cleanup_log ${whereClause}`;
        const listSql = `
            SELECT * FROM tailscale_machine_cleanup_log
            ${whereClause}
            ORDER BY create_time DESC, id DESC
            LIMIT ? OFFSET ?
        `;

        const [countRow, listRes] = await Promise.all([
            __sqliteDB.selectOne(countSql, params, { print: null }, TAILSCALE_DB_NAME),
            __sqliteDB.selectAll(listSql, [...params, pageSize, offset], { print: null }, TAILSCALE_DB_NAME)
        ]);

        const total = Number(countRow?.total || 0);
        return {
            total,
            page,
            pageSize,
            totalPages: Math.max(1, Math.ceil(total / pageSize)),
            items: (listRes?.data || []).map(mapLogRow)
        };
    }
};
