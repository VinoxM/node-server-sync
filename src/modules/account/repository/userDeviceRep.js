const dbName = 'account';

const SELECT_FIELDS = 'id, uid, client_id AS clientId, device_id AS deviceId, device_name AS deviceName, '
    + 'custom_name AS customName, platform, token_hash AS tokenHash, '
    + 'last_login_ip AS lastLoginIp, last_user_agent AS lastUserAgent, '
    + 'last_active_time AS lastActiveTime, create_time AS createTime';

/**
 * 全生态统一用户设备数据访问仓储 (`account.db -> user_devices`)
 */
export default {
    /**
     * 查询指定用户的全部已登记设备（按最近活跃时间倒序）
     * @param {number} uid
     */
    selectByUid: (uid) => {
        const sql = `SELECT ${SELECT_FIELDS} FROM user_devices WHERE uid = ? ORDER BY last_active_time DESC`;
        return __sqliteDB.selectAll(sql, [uid], { print: false }, dbName);
    },

    /**
     * 按 (uid, clientId, deviceId) 精确查询设备
     * @param {number} uid
     * @param {string} clientId
     * @param {string} deviceId
     */
    selectByUidClientDevice: (uid, clientId, deviceId) => {
        const sql = `SELECT ${SELECT_FIELDS} FROM user_devices WHERE uid = ? AND client_id = ? AND device_id = ?`;
        return __sqliteDB.selectOne(sql, [uid, clientId, deviceId], { print: false }, dbName);
    },

    /**
     * 按 (uid, deviceId) 查询全部匹配客户端设备（供 Magic Book 同步白名单校验与兼容层使用）
     * @param {number} uid
     * @param {string} deviceId
     */
    selectByUidAndDeviceId: (uid, deviceId) => {
        const sql = `SELECT ${SELECT_FIELDS} FROM user_devices WHERE uid = ? AND device_id = ? ORDER BY last_active_time DESC`;
        return __sqliteDB.selectAll(sql, [uid, deviceId], { print: false }, dbName);
    },

    /**
     * 按 tokenHash 查询关联设备
     * @param {string} tokenHash
     */
    selectByTokenHash: (tokenHash) => {
        const sql = `SELECT ${SELECT_FIELDS} FROM user_devices WHERE token_hash = ?`;
        return __sqliteDB.selectOne(sql, [tokenHash], { print: false }, dbName);
    },

    /**
     * 登记或刷新设备记录（冲突时保留用户已设置的 custom_name）
     */
    upsertDevice: ({
        uid,
        clientId,
        deviceId,
        deviceName,
        platform = 'web',
        tokenHash = null,
        lastLoginIp = null,
        lastUserAgent = null,
        lastActiveTime = null,
        createTime = null
    }) => {
        const now = new Date().toISOString();
        const activeTime = lastActiveTime || now;
        const cTime = createTime || now;
        const sql = `INSERT INTO user_devices `
            + `(uid, client_id, device_id, device_name, custom_name, platform, token_hash, last_login_ip, last_user_agent, last_active_time, create_time) `
            + `VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?) `
            + `ON CONFLICT(uid, client_id, device_id) DO UPDATE SET `
            + `device_name = excluded.device_name, `
            + `platform = excluded.platform, `
            + `token_hash = COALESCE(excluded.token_hash, user_devices.token_hash), `
            + `last_login_ip = COALESCE(excluded.last_login_ip, user_devices.last_login_ip), `
            + `last_user_agent = COALESCE(excluded.last_user_agent, user_devices.last_user_agent), `
            + `last_active_time = excluded.last_active_time`;
        return __sqliteDB.insert(sql, [
            uid,
            clientId,
            deviceId,
            deviceName,
            platform,
            tokenHash,
            lastLoginIp,
            lastUserAgent,
            activeTime,
            cTime
        ], { print: false }, dbName);
    },

    /**
     * 更新自定义设备备注名（传 null 表示恢复默认自动识别名）
     */
    updateCustomName: (uid, clientId, deviceId, customName) => {
        const sql = `UPDATE user_devices SET custom_name = ? WHERE uid = ? AND client_id = ? AND device_id = ?`;
        return __sqliteDB.update(sql, [customName ?? null, uid, clientId, deviceId], { print: false }, dbName);
    },

    /**
     * 刷新设备活跃时间（及可选最新来源 IP）
     */
    updateActiveTime: (uid, deviceId, { clientId = null, loginIp = null, lastActiveTime = null } = {}) => {
        const activeTime = lastActiveTime || new Date().toISOString();
        if (clientId) {
            const sql = `UPDATE user_devices SET last_active_time = ?, last_login_ip = COALESCE(?, last_login_ip) `
                + `WHERE uid = ? AND client_id = ? AND device_id = ?`;
            return __sqliteDB.update(sql, [activeTime, loginIp ?? null, uid, clientId, deviceId], { print: false }, dbName);
        }
        const sql = `UPDATE user_devices SET last_active_time = ?, last_login_ip = COALESCE(?, last_login_ip) `
            + `WHERE uid = ? AND device_id = ?`;
        return __sqliteDB.update(sql, [activeTime, loginIp ?? null, uid, deviceId], { print: false }, dbName);
    },

    /**
     * 按 tokenHash 解除绑定（会话下线但保留设备历史记录）
     */
    clearTokenHashByHash: (tokenHash) => {
        const sql = `UPDATE user_devices SET token_hash = NULL WHERE token_hash = ?`;
        return __sqliteDB.update(sql, [tokenHash], { print: false }, dbName);
    },

    /**
     * 清除指定用户在某客户端下的 tokenHash 绑定
     */
    clearTokenHashByUidAndClient: (uid, clientId) => {
        const sql = `UPDATE user_devices SET token_hash = NULL WHERE uid = ? AND client_id = ?`;
        return __sqliteDB.update(sql, [uid, clientId], { print: false }, dbName);
    },

    /**
     * 清除指定用户全部设备的 tokenHash 绑定（改密重置全端会话）
     */
    clearTokenHashByUid: (uid) => {
        const sql = `UPDATE user_devices SET token_hash = NULL WHERE uid = ?`;
        return __sqliteDB.update(sql, [uid], { print: false }, dbName);
    },

    /**
     * 精确删除单个设备记录
     */
    deleteByUidClientDevice: (uid, clientId, deviceId) => {
        const sql = `DELETE FROM user_devices WHERE uid = ? AND client_id = ? AND device_id = ?`;
        return __sqliteDB.delete(sql, [uid, clientId, deviceId], { print: false }, dbName);
    },

    /**
     * 按 (uid, deviceId) 删除匹配设备（供 Magic Book 兼容层移除接口使用）
     */
    deleteByUidAndDeviceId: (uid, deviceId) => {
        const sql = `DELETE FROM user_devices WHERE uid = ? AND device_id = ?`;
        return __sqliteDB.delete(sql, [uid, deviceId], { print: false }, dbName);
    },

    /**
     * 删除指定用户在某客户端下的设备（可选保留指定 deviceId）
     */
    deleteByUidAndClient: (uid, clientId, excludeDeviceId = null) => {
        if (excludeDeviceId) {
            const sql = `DELETE FROM user_devices WHERE uid = ? AND client_id = ? AND device_id != ?`;
            return __sqliteDB.delete(sql, [uid, clientId, excludeDeviceId], { print: false }, dbName);
        }
        const sql = `DELETE FROM user_devices WHERE uid = ? AND client_id = ?`;
        return __sqliteDB.delete(sql, [uid, clientId], { print: false }, dbName);
    }
};
