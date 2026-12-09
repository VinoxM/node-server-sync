import { USER_STATUS } from '../constants/accountConst.js';

const dbName = 'account';

const getExecutor = (tx) => {
    if (tx) {
        return {
            insert: (sql, params, opts) => tx.insert(sql, params, opts),
            update: (sql, params, opts) => tx.update(sql, params, opts),
            delete: (sql, params, opts) => tx.delete(sql, params, opts),
            selectAll: (sql, params, opts) => tx.selectAll(sql, params, opts),
            selectOne: (sql, params, opts) => tx.selectOne(sql, params, opts)
        };
    }
    return {
        insert: (sql, params, opts) => __sqliteDB.insert(sql, params, opts, dbName),
        update: (sql, params, opts) => __sqliteDB.update(sql, params, opts, dbName),
        delete: (sql, params, opts) => __sqliteDB.delete(sql, params, opts, dbName),
        selectAll: (sql, params, opts) => __sqliteDB.selectAll(sql, params, opts, dbName),
        selectOne: (sql, params, opts) => __sqliteDB.selectOne(sql, params, opts, dbName)
    };
};

/**
 * 用户账户数据访问仓库
 */
export default {
    /**
     * 判断指定用户名的用户是否存在（精确匹配）
     * @param {string} uname - 用户名
     * @returns {Promise<boolean>}
     */
    userExists: async (uname) => {
        const sql = `SELECT COUNT(uname) AS count FROM auth_user WHERE uname = ?`;
        return __sqliteDB.selectOne(sql, [uname], null, dbName).then(res => Number(res?.count || 0) >= 1);
    },

    /**
     * 不区分大小写查询重名用户（用于创建用户与修改登录名判重）
     * @param {string} uname
     * @param {number|null} [excludeUid=null]
     * @returns {Promise<{ id: number, uname: string }|null>}
     */
    selectByUnameIgnoreCase: (uname, excludeUid = null) => {
        if (excludeUid !== null && excludeUid !== undefined) {
            const sql = `SELECT id, uname FROM auth_user WHERE LOWER(uname) = LOWER(?) AND id != ? LIMIT 1`;
            return __sqliteDB.selectOne(sql, [uname, Number(excludeUid)], null, dbName);
        }
        const sql = `SELECT id, uname FROM auth_user WHERE LOWER(uname) = LOWER(?) LIMIT 1`;
        return __sqliteDB.selectOne(sql, [uname], null, dbName);
    },

    /**
     * 根据用户名查询用户信息（包含加密密码、昵称与状态）
     * @param {string} uname - 用户名
     * @returns {Promise<{ id: number, uname: string, nickname: string|null, password: string, status: string, disabledAt: string|null }|null>}
     */
    selectByUname: (uname) => {
        const sql = `SELECT id, uname, nickname, avatar_minio_link AS avatarMinioLink, password, status, disabled_at AS disabledAt FROM auth_user WHERE uname = ?`;
        return __sqliteDB.selectOne(sql, [uname], null, dbName);
    },

    /**
     * 按主键 ID 查询含密码的完整记录（供自助改密使用）
     * @param {number} uid
     * @returns {Promise<{ id: number, uname: string, nickname: string|null, avatarMinioLink: string|null, password: string, status: string, disabledAt: string|null }|null>}
     */
    selectByIdWithPassword: (uid) => {
        const sql = `SELECT id, uname, nickname, avatar_minio_link AS avatarMinioLink, password, status, disabled_at AS disabledAt FROM auth_user WHERE id = ?`;
        return __sqliteDB.selectOne(sql, [Number(uid)], null, dbName);
    },

    /**
     * 根据用户名与密码查询用户基础信息（用于登录验证）
     * @param {string} uname - 用户名
     * @param {string} password - 加密后的密码密文
     * @returns {Promise<{ id: number, uname: string, nickname: string|null, avatarMinioLink: string|null, status: string }|null>}
     */
    selectByUnameAndPassword: (uname, password) => {
        const sql = `SELECT id, uname, nickname, avatar_minio_link AS avatarMinioLink, status FROM auth_user WHERE uname = ? AND password = ?`;
        return __sqliteDB.selectOne(sql, [uname, password], null, dbName);
    },

    /**
     * 插入一条新用户记录（默认将 nickname 初始化为与 uname 一致；若用户名已存在则跳过）
     * @param {string} uname - 用户名
     * @param {string} password - 加密后的密码密文
     * @param {string} [nickname] - 展示昵称（缺省与 uname 一致）
     * @returns {Promise<number>} 插入影响的行数 (1 表示成功，0 表示用户名已存在或参数为空)
     */
    insertOne: async (uname, password, nickname = uname) => {
        if (__isAnyBlank(uname, password)) {
            return Promise.resolve(0);
        }
        const sql = 'INSERT INTO auth_user (uname, nickname, password, status, disabled_at, update_time, create_time) '
            + 'SELECT ?, ?, ?, ?, NULL, ?, ? WHERE NOT EXISTS (SELECT 1 FROM auth_user WHERE LOWER(uname) = LOWER(?))';
        const now = new Date();
        const finalNickname = typeof nickname === 'string' && nickname.trim() ? nickname.trim() : uname;
        const params = [uname, finalNickname, password, USER_STATUS.ACTIVE, now, now, uname];
        return __sqliteDB.insert(sql, params, null, dbName).then(res => res.rows);
    },

    /**
     * 根据用户名更新用户密码及更新时间
     * @param {string} uname - 用户名
     * @param {string} password - 新的加密密码密文
     * @returns {Promise<number>}
     */
    updatePasswordByUname: async (uname, password) => {
        if (__isAnyBlank(uname, password)) {
            return Promise.resolve(0);
        }
        const sql = 'UPDATE auth_user SET password = ?, update_time = ? WHERE uname = ?';
        const params = [password, new Date(), uname];
        return __sqliteDB.update(sql, params, null, dbName).then(res => res.rows);
    },

    /**
     * 按主键 ID 更新用户密码及更新时间
     * @param {number} uid
     * @param {string} password
     * @returns {Promise<number>}
     */
    updatePasswordById: async (uid, password) => {
        const numUid = Number(uid);
        if (!Number.isInteger(numUid) || numUid <= 0 || __isBlank(password)) {
            return Promise.resolve(0);
        }
        const sql = 'UPDATE auth_user SET password = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [password, new Date(), numUid], null, dbName).then(res => res.rows);
    },

    /**
     * 按主键 ID 更新展示昵称
     * @param {number} uid
     * @param {string} nickname
     * @returns {Promise<number>}
     */
    updateNicknameById: async (uid, nickname) => {
        const numUid = Number(uid);
        if (!Number.isInteger(numUid) || numUid <= 0) {
            return Promise.resolve(0);
        }
        const sql = 'UPDATE auth_user SET nickname = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [nickname, new Date(), numUid], null, dbName).then(res => res.rows);
    },

    /**
     * 按主键 ID 更新或清空头像 MinIO 对象路径
     * @param {number} uid
     * @param {string|null} avatarMinioLink
     * @returns {Promise<number>}
     */
    updateAvatarMinioLinkById: async (uid, avatarMinioLink) => {
        const numUid = Number(uid);
        if (!Number.isInteger(numUid) || numUid <= 0) {
            return Promise.resolve(0);
        }
        const cleanLink = typeof avatarMinioLink === 'string' && avatarMinioLink.trim()
            ? avatarMinioLink.trim()
            : null;
        const sql = 'UPDATE auth_user SET avatar_minio_link = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [cleanLink, new Date(), numUid], null, dbName).then(res => res.rows);
    },

    /**
     * 按主键 ID 更新登录名（可选同步更新未自定义过的 nickname）
     * @param {number} uid
     * @param {string} newUname
     * @param {{ syncNickname?: boolean }} [options={}]
     * @returns {Promise<number>}
     */
    updateUnameById: async (uid, newUname, { syncNickname = false } = {}) => {
        const numUid = Number(uid);
        if (!Number.isInteger(numUid) || numUid <= 0 || __isBlank(newUname)) {
            return Promise.resolve(0);
        }
        if (syncNickname) {
            const sql = 'UPDATE auth_user SET uname = ?, nickname = ?, update_time = ? WHERE id = ?';
            return __sqliteDB.update(sql, [newUname, newUname, new Date(), numUid], null, dbName).then(res => res.rows);
        }
        const sql = 'UPDATE auth_user SET uname = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [newUname, new Date(), numUid], null, dbName).then(res => res.rows);
    },

    /**
     * 按主键 ID 更新账号启用/禁用状态
     * @param {number} uid
     * @param {string} status
     * @param {Date|string|null} [disabledAt=null]
     * @returns {Promise<number>}
     */
    updateStatusById: async (uid, status, disabledAt = null) => {
        const numUid = Number(uid);
        if (!Number.isInteger(numUid) || numUid <= 0 || __isBlank(status)) {
            return Promise.resolve(0);
        }
        const sql = 'UPDATE auth_user SET status = ?, disabled_at = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [status, disabledAt, new Date(), numUid], null, dbName).then(res => res.rows);
    },

    /**
     * 按主键 ID 硬删除用户主表记录（支持事务）
     * @param {number} uid
     * @param {any} [tx]
     * @returns {Promise<number>}
     */
    deleteById: async (uid, tx) => {
        const numUid = Number(uid);
        if (!Number.isInteger(numUid) || numUid <= 0) {
            return Promise.resolve(0);
        }
        const res = await getExecutor(tx).delete(`DELETE FROM auth_user WHERE id = ?`, [numUid]);
        return res?.rows ? Number(res.rows) : 0;
    },

    /**
     * 按主键 ID 查询脱敏用户基础信息
     * @param {number} uid
     * @returns {Promise<{ id: number, uname: string, nickname: string|null, status: string, disabledAt: string|null, createTime: string, updateTime: string }|null>}
     */
    selectById: (uid) => {
        const sql = `SELECT id, uname, nickname, avatar_minio_link AS avatarMinioLink, status, disabled_at AS disabledAt, create_time AS createTime, update_time AS updateTime FROM auth_user WHERE id = ?`;
        return __sqliteDB.selectOne(sql, [Number(uid)], null, dbName);
    },

    /**
     * 按用户名批量查询用户 ID（用于启动期 bootstrapAccountRoles）
     * @param {string[]} unames
     * @returns {Promise<Array<{ id: number, uname: string }>>}
     */
    selectIdsByUnames: async (unames) => {
        if (!Array.isArray(unames) || unames.length === 0) {
            return [];
        }
        const placeholders = unames.map(() => '?').join(', ');
        const sql = `SELECT id, uname FROM auth_user WHERE uname IN (${placeholders})`;
        const res = await __sqliteDB.selectAll(sql, unames, null, dbName);
        return res?.data || [];
    },

    /**
     * 查询全部用户脱敏列表（绝不返回密码字段）
     * @returns {Promise<Array<{ id: number, uname: string, nickname: string|null, status: string, disabledAt: string|null, createTime: string, updateTime: string }>>}
     */
    selectAllSafe: async () => {
        const sql = `SELECT id, uname, nickname, avatar_minio_link AS avatarMinioLink, status, disabled_at AS disabledAt, create_time AS createTime, update_time AS updateTime FROM auth_user ORDER BY id ASC`;
        const res = await __sqliteDB.selectAll(sql, [], null, dbName);
        return res?.data || [];
    }
};
