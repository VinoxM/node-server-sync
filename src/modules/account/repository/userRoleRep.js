const dbName = 'account';

const getExecutor = (tx) => {
    if (tx) {
        return {
            insert: (sql, params, opts) => tx.insert(sql, params, opts),
            delete: (sql, params, opts) => tx.delete(sql, params, opts),
            selectAll: (sql, params, opts) => tx.selectAll(sql, params, opts),
            selectOne: (sql, params, opts) => tx.selectOne(sql, params, opts)
        };
    }
    return {
        insert: (sql, params, opts) => __sqliteDB.insert(sql, params, opts, dbName),
        delete: (sql, params, opts) => __sqliteDB.delete(sql, params, opts, dbName),
        selectAll: (sql, params, opts) => __sqliteDB.selectAll(sql, params, opts, dbName),
        selectOne: (sql, params, opts) => __sqliteDB.selectOne(sql, params, opts, dbName)
    };
};

/**
 * 用户多角色关联表仓储 (`account.db -> user_roles`)
 */
export default {
    /**
     * 查询指定用户的角色列表（命中 PRIMARY KEY (uid, role) 前缀索引）
     * @param {number} uid
     * @param {any} [tx]
     * @returns {Promise<string[]>}
     */
    selectRolesByUid: async (uid, tx) => {
        const sql = `SELECT role FROM user_roles WHERE uid = ?`;
        const res = await getExecutor(tx).selectAll(sql, [uid]);
        return (res?.data || []).map((row) => row.role);
    },

    /**
     * 查询全量用户角色映射（供管理后台列表一次性组装，避免 N+1 查询）
     * @param {any} [tx]
     * @returns {Promise<Array<{ uid: number, role: string }>>}
     */
    selectAllUserRoles: async (tx) => {
        const sql = `SELECT uid, role FROM user_roles`;
        const res = await getExecutor(tx).selectAll(sql, []);
        return res?.data || [];
    },

    /**
     * 统计拥有指定角色的用户数量（命中 idx_user_roles_role 索引）
     * @param {string} role
     * @param {any} [tx]
     * @returns {Promise<number>}
     */
    countByRole: async (role, tx) => {
        const sql = `SELECT COUNT(1) AS count FROM user_roles WHERE role = ?`;
        const res = await getExecutor(tx).selectOne(sql, [role]);
        return res?.count ? Number(res.count) : 0;
    },

    /**
     * 统计除指定用户外，仍拥有某角色的用户数量（用于防移除最后一个管理员）
     * @param {string} role
     * @param {number} excludeUid
     * @param {any} [tx]
     * @returns {Promise<number>}
     */
    countOtherUsersByRole: async (role, excludeUid, tx) => {
        const sql = `SELECT COUNT(1) AS count FROM user_roles WHERE role = ? AND uid != ?`;
        const res = await getExecutor(tx).selectOne(sql, [role, excludeUid]);
        return res?.count ? Number(res.count) : 0;
    },

    /**
     * 幂等授予单个角色（已存在则跳过）
     * @param {number} uid
     * @param {string} role
     * @param {any} [tx]
     * @returns {Promise<number>} 新增行数 (0 或 1)
     */
    grantRoleIfAbsent: async (uid, role, tx) => {
        const sql = `INSERT OR IGNORE INTO user_roles (uid, role, create_time) VALUES (?, ?, ?)`;
        const now = new Date().toISOString();
        const res = await getExecutor(tx).insert(sql, [uid, role, now]);
        return res?.rows ? Number(res.rows) : 0;
    },

    /**
     * 在事务中全量替换指定用户的角色集合
     * @param {number} uid
     * @param {string[]} roles
     * @param {any} tx
     */
    replaceRolesInTx: async (uid, roles, tx) => {
        const exec = getExecutor(tx);
        await exec.delete(`DELETE FROM user_roles WHERE uid = ?`, [uid]);
        const now = new Date().toISOString();
        for (const role of roles) {
            await exec.insert(
                `INSERT OR IGNORE INTO user_roles (uid, role, create_time) VALUES (?, ?, ?)`,
                [uid, role, now]
            );
        }
    }
};
