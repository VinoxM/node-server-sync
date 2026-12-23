import { TAILSCALE_DB_NAME } from '../constants/tailscaleConst.js';

const SILENT_DB_OPTS = Object.freeze({ print: null });

/**
 * 将 SQLite 行记录归一化为业务实体对象
 * @param {Record<string, any> | null | undefined} row
 * @returns {{
 *   id: number,
 *   device: string,
 *   hostname: string | null,
 *   tag: string,
 *   keyId: string | null,
 *   authKeyCipher: string | null,
 *   reusable: boolean,
 *   ephemeral: boolean,
 *   preauthorized: boolean,
 *   expirySeconds: number,
 *   keyCreatedAt: string | null,
 *   keyExpiresAt: string | null,
 *   prevKeyId: string | null,
 *   prevKeyRevokeAfter: string | null,
 *   enabled: boolean,
 *   status: string,
 *   remark: string | null,
 *   lastRotatedAt: string | null,
 *   lastSyncAt: string | null,
 *   createTime: string,
 *   updateTime: string
 * } | null}
 */
function mapRow(row) {
    if (!row) return null;
    const rawExpiry = row.expirySeconds ?? row.expiry_seconds;
    return {
        id: Number(row.id),
        device: row.device,
        hostname: row.hostname ?? null,
        tag: row.tag,
        keyId: row.keyId ?? row.key_id ?? null,
        authKeyCipher: row.authKeyCipher ?? row.auth_key_cipher ?? null,
        reusable: Number(row.reusable) === 1,
        ephemeral: Number(row.ephemeral) === 1,
        preauthorized: Number(row.preauthorized) === 1,
        expirySeconds: Number(rawExpiry),
        keyCreatedAt: row.keyCreatedAt ?? row.key_created_at ?? null,
        keyExpiresAt: row.keyExpiresAt ?? row.key_expires_at ?? null,
        prevKeyId: row.prevKeyId ?? row.prev_key_id ?? null,
        prevKeyRevokeAfter: row.prevKeyRevokeAfter ?? row.prev_key_revoke_after ?? null,
        protectMachine: Number(row.protectMachine ?? row.protect_machine ?? 0) === 1,
        enabled: Number(row.enabled) === 1,
        status: row.status,
        remark: row.remark ?? null,
        lastRotatedAt: row.lastRotatedAt ?? row.last_rotated_at ?? null,
        lastSyncAt: row.lastSyncAt ?? row.last_sync_at ?? null,
        createTime: row.createTime ?? row.create_time ?? null,
        updateTime: row.updateTime ?? row.update_time ?? null
    };
}

/**
 * Tailscale 受管设备 Auth-Key 数据访问仓库 (`tailscale.db -> tailscale_device_key`)
 * 所有涉及 `auth_key_cipher` 的读写均显式关闭 SQL 参数日志打印以防敏感数据外泄
 */
export default {
    /**
     * 查询全部受管设备记录（按设备名升序）
     */
    selectAll: async () => {
        const sql = 'SELECT * FROM tailscale_device_key ORDER BY device ASC';
        const res = await __sqliteDB.selectAll(sql, [], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
        return (res?.data || []).map(mapRow);
    },

    /**
     * 查询所有已启用的受管设备记录
     */
    selectEnabled: async () => {
        const sql = 'SELECT * FROM tailscale_device_key WHERE enabled = 1 ORDER BY device ASC';
        const res = await __sqliteDB.selectAll(sql, [], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
        return (res?.data || []).map(mapRow);
    },

    /**
     * 按逻辑设备名查询单条记录
     * @param {string} device
     */
    selectByDevice: async (device) => {
        const sql = 'SELECT * FROM tailscale_device_key WHERE device = ? LIMIT 1';
        const row = await __sqliteDB.selectOne(sql, [device], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
        return mapRow(row);
    },

    /**
     * 查询已到达宽限期、待吊销旧 key 的记录列表
     * @param {string} nowIso - 当前 UTC ISO 时间字符串
     */
    selectPendingPrevKeyRevocations: async (nowIso) => {
        const sql = `
            SELECT * FROM tailscale_device_key
            WHERE prev_key_id IS NOT NULL
              AND prev_key_id != ''
              AND prev_key_revoke_after IS NOT NULL
              AND prev_key_revoke_after <= ?
            ORDER BY prev_key_revoke_after ASC
        `;
        const res = await __sqliteDB.selectAll(sql, [nowIso], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
        return (res?.data || []).map(mapRow);
    },

    /**
     * 新增受管设备与加密 Auth-Key 记录
     */
    insert: async (record) => {
        const sql = `
            INSERT INTO tailscale_device_key (
                device, hostname, tag, key_id, auth_key_cipher,
                reusable, ephemeral, preauthorized, expiry_seconds,
                key_created_at, key_expires_at,
                prev_key_id, prev_key_revoke_after,
                protect_machine, enabled, status, remark,
                last_rotated_at, last_sync_at, create_time, update_time
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const params = [
            record.device,
            record.hostname ?? null,
            record.tag,
            record.keyId ?? null,
            record.authKeyCipher ?? null,
            record.reusable ? 1 : 0,
            record.ephemeral ? 1 : 0,
            record.preauthorized ? 1 : 0,
            record.expirySeconds,
            record.keyCreatedAt ?? null,
            record.keyExpiresAt ?? null,
            record.prevKeyId ?? null,
            record.prevKeyRevokeAfter ?? null,
            record.protectMachine ? 1 : 0,
            record.enabled ? 1 : 0,
            record.status,
            record.remark ?? null,
            record.lastRotatedAt ?? null,
            record.lastSyncAt ?? null,
            record.createTime,
            record.updateTime
        ];
        return __sqliteDB.insert(sql, params, SILENT_DB_OPTS, TAILSCALE_DB_NAME);
    },

    /**
     * 轮换新 Auth-Key 后原子更新密钥与旧 Key 宽限期信息
     */
    updateKeyAfterRotation: async (record) => {
        const sql = `
            UPDATE tailscale_device_key
            SET tag = ?,
                key_id = ?,
                auth_key_cipher = ?,
                key_created_at = ?,
                key_expires_at = ?,
                prev_key_id = ?,
                prev_key_revoke_after = ?,
                status = ?,
                last_rotated_at = ?,
                last_sync_at = ?,
                update_time = ?
            WHERE device = ?
        `;
        const params = [
            record.tag,
            record.keyId,
            record.authKeyCipher,
            record.keyCreatedAt ?? null,
            record.keyExpiresAt ?? null,
            record.prevKeyId ?? null,
            record.prevKeyRevokeAfter ?? null,
            record.status,
            record.lastRotatedAt,
            record.lastSyncAt,
            record.updateTime,
            record.device
        ];
        return __sqliteDB.update(sql, params, SILENT_DB_OPTS, TAILSCALE_DB_NAME);
    },

    /**
     * 更新设备元信息、启用状态与默认签发策略
     */
    updateMeta: async (record) => {
        const sql = `
            UPDATE tailscale_device_key
            SET hostname = ?,
                reusable = ?,
                ephemeral = ?,
                preauthorized = ?,
                expiry_seconds = ?,
                protect_machine = ?,
                enabled = ?,
                status = ?,
                remark = ?,
                update_time = ?
            WHERE device = ?
        `;
        const params = [
            record.hostname ?? null,
            record.reusable ? 1 : 0,
            record.ephemeral ? 1 : 0,
            record.preauthorized ? 1 : 0,
            record.expirySeconds,
            record.protectMachine ? 1 : 0,
            record.enabled ? 1 : 0,
            record.status,
            record.remark ?? null,
            record.updateTime,
            record.device
        ];
        return __sqliteDB.update(sql, params, SILENT_DB_OPTS, TAILSCALE_DB_NAME);
    },

    /**
     * 对账后更新远端过期时间、状态与同步时间
     */
    updateSyncInfo: async ({ device, keyExpiresAt, status, lastSyncAt, updateTime }) => {
        const sql = `
            UPDATE tailscale_device_key
            SET key_expires_at = ?,
                status = ?,
                last_sync_at = ?,
                update_time = ?
            WHERE device = ?
        `;
        return __sqliteDB.update(sql, [keyExpiresAt ?? null, status, lastSyncAt, updateTime, device], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
    },

    /**
     * 清空已吊销的旧 key 宽限记录
     */
    clearPrevKey: async ({ device, updateTime }) => {
        const sql = `
            UPDATE tailscale_device_key
            SET prev_key_id = NULL,
                prev_key_revoke_after = NULL,
                update_time = ?
            WHERE device = ?
        `;
        return __sqliteDB.update(sql, [updateTime, device], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
    },

    /**
     * 按逻辑设备名删除记录
     * @param {string} device
     */
    deleteByDevice: async (device) => {
        const sql = 'DELETE FROM tailscale_device_key WHERE device = ?';
        return __sqliteDB.delete(sql, [device], SILENT_DB_OPTS, TAILSCALE_DB_NAME);
    }
};
