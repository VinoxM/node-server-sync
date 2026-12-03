const dbName = 'magic_book';

const getExecutor = (tx) => {
    if (tx) {
        return {
            insert: (sql, params, opts) => tx.insert(sql, params, opts),
            update: (sql, params, opts) => tx.update(sql, params, opts),
            delete: (sql, params, opts) => tx.delete(sql, params, opts),
            selectAll: (sql, params, opts) => tx.selectAll(sql, params, opts),
            selectOne: (sql, params, opts) => tx.selectOne(sql, params, opts),
        };
    }
    return {
        insert: (sql, params, opts) => __sqliteDB.insert(sql, params, opts, dbName),
        update: (sql, params, opts) => __sqliteDB.update(sql, params, opts, dbName),
        delete: (sql, params, opts) => __sqliteDB.delete(sql, params, opts, dbName),
        selectAll: (sql, params, opts) => __sqliteDB.selectAll(sql, params, opts, dbName),
        selectOne: (sql, params, opts) => __sqliteDB.selectOne(sql, params, opts, dbName),
    };
};

/**
 * 待办页签快照数据访问仓库 (Magic Book Todo Tabs Repository)
 */
export default {
    /**
     * 查询单条页签记录
     * @param {number} uid
     * @param {string} id - 页签 UUID
     * @param {any} [tx]
     */
    selectTab: (uid, id, tx) => {
        const sql = `SELECT id, uid, title, color, icon, rank, `
            + `linked_profile_id AS linkedProfileId, is_archived AS isArchived, `
            + `client_version AS clientVersion, client_timestamp AS clientTimestamp, `
            + `is_deleted AS isDeleted, update_time AS updateTime, create_time AS createTime `
            + `FROM todo_tabs WHERE uid = ? AND id = ?`;
        return getExecutor(tx).selectOne(sql, [uid, id]);
    },

    /**
     * 按 LWW (client_timestamp / client_version) 条件写入或更新页签快照
     * @param {{
     *   id: string,
     *   uid: number,
     *   title?: string,
     *   color?: string,
     *   icon?: string,
     *   rank?: string,
     *   linkedProfileId?: string|null,
     *   isArchived?: number|boolean,
     *   clientVersion?: number,
     *   clientTimestamp?: number,
     *   isDeleted?: number|boolean,
     *   createTime?: string
     * }} tab
     * @param {any} [tx]
     */
    upsertTab: (tab, tx) => {
        const now = new Date().toISOString();
        const createTime = tab.createTime || now;
        const deletedFlag = tab.isDeleted ? 1 : 0;
        const archivedFlag = tab.isArchived ? 1 : 0;
        const clientVersion = Number(tab.clientVersion) || 1;
        const clientTimestamp = Number(tab.clientTimestamp) || Date.now();

        const sql = `INSERT INTO todo_tabs `
            + `(id, uid, title, color, icon, rank, linked_profile_id, is_archived, `
            + `client_version, client_timestamp, is_deleted, update_time, create_time) `
            + `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) `
            + `ON CONFLICT (uid, id) DO UPDATE SET `
            + `title = CASE WHEN excluded.is_deleted = 1 AND excluded.title = '' THEN todo_tabs.title ELSE excluded.title END, `
            + `color = CASE WHEN excluded.is_deleted = 1 AND excluded.color = '' THEN todo_tabs.color ELSE excluded.color END, `
            + `icon = CASE WHEN excluded.is_deleted = 1 AND excluded.icon = '' THEN todo_tabs.icon ELSE excluded.icon END, `
            + `rank = CASE WHEN excluded.is_deleted = 1 AND excluded.rank = '' THEN todo_tabs.rank ELSE excluded.rank END, `
            + `linked_profile_id = CASE WHEN excluded.is_deleted = 1 AND excluded.linked_profile_id IS NULL THEN todo_tabs.linked_profile_id ELSE excluded.linked_profile_id END, `
            + `is_archived = excluded.is_archived, `
            + `client_version = excluded.client_version, `
            + `client_timestamp = excluded.client_timestamp, `
            + `is_deleted = excluded.is_deleted, `
            + `update_time = excluded.update_time `
            + `WHERE excluded.client_timestamp > todo_tabs.client_timestamp `
            + `OR (excluded.client_timestamp = todo_tabs.client_timestamp AND excluded.client_version >= todo_tabs.client_version)`;

        return getExecutor(tx).insert(sql, [
            tab.id,
            tab.uid,
            tab.title ?? '',
            tab.color ?? '',
            tab.icon ?? '',
            tab.rank ?? '',
            tab.linkedProfileId ?? null,
            archivedFlag,
            clientVersion,
            clientTimestamp,
            deletedFlag,
            now,
            createTime
        ]);
    },

    /**
     * 查询用户全部活跃页签 (命中 idx_todo_tabs_query 复合索引)
     * @param {number} uid
     * @param {any} [tx]
     */
    selectActiveTabs: (uid, tx) => {
        const sql = `SELECT id, title, color, icon, rank, `
            + `linked_profile_id AS linkedProfileId, is_archived AS isArchived, `
            + `client_version AS clientVersion, client_timestamp AS clientTimestamp, `
            + `update_time AS updateTime, create_time AS createTime `
            + `FROM todo_tabs `
            + `WHERE uid = ? AND is_deleted = 0 `
            + `ORDER BY rank ASC, id ASC`;
        return getExecutor(tx).selectAll(sql, [uid]);
    },

    /**
     * 统计用户活跃页签数量
     * @param {number} uid
     * @param {any} [tx]
     */
    countActiveTabs: async (uid, tx) => {
        const sql = `SELECT COUNT(1) AS count FROM todo_tabs WHERE uid = ? AND is_deleted = 0`;
        const res = await getExecutor(tx).selectOne(sql, [uid]);
        return res?.count ? Number(res.count) : 0;
    }
};
