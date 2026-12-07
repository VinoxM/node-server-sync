const dbName = 'account';

/**
 * 个人访问令牌数据访问仓储 (`account.db -> user_api_tokens`)
 */
export default {
    /**
     * 插入一条新个人访问令牌记录（仅存哈希）
     * @param {{
     *   id: string,
     *   uid: number,
     *   name: string,
     *   tokenPrefix: string,
     *   tokenHash: string,
     *   scopes: string,
     *   expireTime: string|null,
     *   createTime: string
     * }} record
     */
    insertToken: (record) => {
        const sql = `INSERT INTO user_api_tokens `
            + `(id, uid, name, token_prefix, token_hash, scopes, expire_time, is_revoked, create_time) `
            + `VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`;
        return __sqliteDB.insert(sql, [
            record.id,
            record.uid,
            record.name,
            record.tokenPrefix,
            record.tokenHash,
            record.scopes,
            record.expireTime,
            record.createTime
        ], null, dbName);
    },

    /**
     * 按哈希精确查找令牌（命中 idx_user_api_tokens_hash 唯一索引）
     * @param {string} tokenHash
     */
    selectByHash: (tokenHash) => {
        const sql = `SELECT id, uid, name, token_prefix AS tokenPrefix, token_hash AS tokenHash, `
            + `scopes, last_used_time AS lastUsedTime, last_used_ip AS lastUsedIp, `
            + `expire_time AS expireTime, is_revoked AS isRevoked, create_time AS createTime `
            + `FROM user_api_tokens WHERE token_hash = ?`;
        return __sqliteDB.selectOne(sql, [tokenHash], null, dbName);
    },

    /**
     * 按 uid 与 id 查找令牌（用于吊销前获取 tokenHash 以清理缓存）
     * @param {number} uid
     * @param {string} id
     */
    selectByUidAndId: (uid, id) => {
        const sql = `SELECT id, uid, token_hash AS tokenHash, is_revoked AS isRevoked `
            + `FROM user_api_tokens WHERE uid = ? AND id = ?`;
        return __sqliteDB.selectOne(sql, [uid, id], null, dbName);
    },

    /**
     * 查询当前用户的令牌列表（命中 idx_user_api_tokens_uid 复合索引，绝不返回 token_hash）
     * @param {number} uid
     * @param {boolean} [includeRevoked=false]
     */
    selectByUid: (uid, includeRevoked = false) => {
        let sql = `SELECT id, name, token_prefix AS tokenPrefix, scopes, `
            + `last_used_time AS lastUsedTime, last_used_ip AS lastUsedIp, `
            + `expire_time AS expireTime, is_revoked AS isRevoked, create_time AS createTime `
            + `FROM user_api_tokens WHERE uid = ? `;
        const params = [uid];
        if (!includeRevoked) {
            sql += `AND is_revoked = 0 `;
        }
        sql += `ORDER BY create_time DESC`;
        return __sqliteDB.selectAll(sql, params, null, dbName);
    },

    /**
     * 统计当前用户未吊销令牌数量
     * @param {number} uid
     */
    countActiveByUid: async (uid) => {
        const sql = `SELECT COUNT(1) AS count FROM user_api_tokens WHERE uid = ? AND is_revoked = 0`;
        const res = await __sqliteDB.selectOne(sql, [uid], null, dbName);
        return res?.count ? Number(res.count) : 0;
    },

    /**
     * 吊销指定用户的令牌（强制携带 uid 防止越权）
     * @param {number} uid
     * @param {string} id
     */
    revokeByUidAndId: (uid, id) => {
        const sql = `UPDATE user_api_tokens SET is_revoked = 1 WHERE uid = ? AND id = ? AND is_revoked = 0`;
        return __sqliteDB.update(sql, [uid, id], null, dbName);
    },

    /**
     * 刷新令牌最近使用时间与来源 IP
     * @param {string} id
     * @param {string} ip
     */
    touchLastUsed: (id, ip) => {
        const now = new Date().toISOString();
        const sql = `UPDATE user_api_tokens SET last_used_time = ?, last_used_ip = ? WHERE id = ?`;
        return __sqliteDB.update(sql, [now, ip || null, id], { print: null }, dbName);
    }
};
