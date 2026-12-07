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
 * 待办条目快照数据访问仓库 (Magic Book Todo Items Repository)
 */
export default {
    /**
     * 查询单条待办条目
     * @param {number} uid
     * @param {string} id - 条目 UUID
     * @param {any} [tx]
     */
    selectItem: (uid, id, tx) => {
        const sql = `SELECT id, uid, tab_id AS tabId, title, note, is_done AS isDone, `
            + `priority, rank, done_time AS doneTime, client_version AS clientVersion, `
            + `client_timestamp AS clientTimestamp, is_deleted AS isDeleted, `
            + `update_time AS updateTime, create_time AS createTime `
            + `FROM todo_items WHERE uid = ? AND id = ?`;
        return getExecutor(tx).selectOne(sql, [uid, id]);
    },

    /**
     * 按 LWW (client_timestamp / client_version) 条件写入或更新待办条目快照
     * @param {{
     *   id: string,
     *   uid: number,
     *   tabId?: string,
     *   title?: string,
     *   note?: string,
     *   isDone?: number|boolean,
     *   priority?: number,
     *   rank?: string,
     *   doneTime?: number|null,
     *   clientVersion?: number,
     *   clientTimestamp?: number,
     *   isDeleted?: number|boolean,
     *   createTime?: string
     * }} item
     * @param {any} [tx]
     */
    upsertItem: (item, tx) => {
        const now = new Date().toISOString();
        const createTime = item.createTime || now;
        const deletedFlag = item.isDeleted ? 1 : 0;
        const doneFlag = item.isDone ? 1 : 0;
        const priority = Number(item.priority) || 0;
        const doneTime = item.doneTime !== undefined && item.doneTime !== null ? Number(item.doneTime) : null;
        const clientVersion = Number(item.clientVersion) || 1;
        const clientTimestamp = Number(item.clientTimestamp) || Date.now();

        const sql = `INSERT INTO todo_items `
            + `(id, uid, tab_id, title, note, is_done, priority, rank, done_time, `
            + `client_version, client_timestamp, is_deleted, update_time, create_time) `
            + `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) `
            + `ON CONFLICT (uid, id) DO UPDATE SET `
            + `tab_id = CASE WHEN excluded.is_deleted = 1 AND excluded.tab_id = '' THEN todo_items.tab_id ELSE excluded.tab_id END, `
            + `title = CASE WHEN excluded.is_deleted = 1 AND excluded.title = '' THEN todo_items.title ELSE excluded.title END, `
            + `note = CASE WHEN excluded.is_deleted = 1 AND excluded.note = '' THEN todo_items.note ELSE excluded.note END, `
            + `is_done = excluded.is_done, `
            + `priority = excluded.priority, `
            + `rank = CASE WHEN excluded.is_deleted = 1 AND excluded.rank = '' THEN todo_items.rank ELSE excluded.rank END, `
            + `done_time = excluded.done_time, `
            + `client_version = excluded.client_version, `
            + `client_timestamp = excluded.client_timestamp, `
            + `is_deleted = excluded.is_deleted, `
            + `update_time = excluded.update_time `
            + `WHERE excluded.client_timestamp > todo_items.client_timestamp `
            + `OR (excluded.client_timestamp = todo_items.client_timestamp AND excluded.client_version >= todo_items.client_version)`;

        return getExecutor(tx).insert(sql, [
            item.id,
            item.uid,
            item.tabId ?? '',
            item.title ?? '',
            item.note ?? '',
            doneFlag,
            priority,
            item.rank ?? '',
            doneTime,
            clientVersion,
            clientTimestamp,
            deletedFlag,
            now,
            createTime
        ]);
    },

    /**
     * Keyset 游标分页查询活跃待办条目 (命中 idx_todo_items_snapshot 复合索引)
     * @param {number} uid
     * @param {string|null} [itemCursor=null] - 上一页最后一条 id
     * @param {number} [limit=300]
     * @param {any} [tx]
     */
    selectActiveItemsKeyset: (uid, itemCursor = null, limit = 300, tx) => {
        let sql = `SELECT id, tab_id AS tabId, title, note, is_done AS isDone, `
            + `priority, rank, done_time AS doneTime, client_version AS clientVersion, `
            + `client_timestamp AS clientTimestamp, update_time AS updateTime, create_time AS createTime `
            + `FROM todo_items `
            + `WHERE uid = ? AND is_deleted = 0 `;
        const params = [uid];

        if (itemCursor) {
            sql += `AND id > ? `;
            params.push(itemCursor);
        }

        sql += `ORDER BY id ASC LIMIT ?`;
        params.push(limit);

        return getExecutor(tx).selectAll(sql, params);
    },

    /**
     * 统计用户活跃待办条目数量
     * @param {number} uid
     * @param {any} [tx]
     */
    countActiveItems: async (uid, tx) => {
        const sql = `SELECT COUNT(1) AS count FROM todo_items WHERE uid = ? AND is_deleted = 0`;
        const res = await getExecutor(tx).selectOne(sql, [uid]);
        return res?.count ? Number(res.count) : 0;
    },

    /**
     * 查询指定用户的活跃待办条目（支持按 tabId、isDone、priority 过滤，按 rank 升序）
     * @param {number} uid
     * @param {{ tabId?: string, isDone?: 0|1, priority?: number }} [filter={}]
     * @param {any} [tx]
     */
    selectActiveItems: (uid, filter = {}, tx) => {
        let sql = `SELECT id, tab_id AS tabId, title, note, is_done AS isDone, `
            + `priority, rank, done_time AS doneTime, client_version AS clientVersion, `
            + `client_timestamp AS clientTimestamp, update_time AS updateTime, create_time AS createTime `
            + `FROM todo_items `
            + `WHERE uid = ? AND is_deleted = 0 `;
        const params = [uid];

        if (filter.tabId) {
            sql += `AND tab_id = ? `;
            params.push(filter.tabId);
        }
        if (filter.isDone === 0 || filter.isDone === 1) {
            sql += `AND is_done = ? `;
            params.push(filter.isDone);
        }
        if (filter.priority === 0 || filter.priority === 1 || filter.priority === 2) {
            sql += `AND priority = ? `;
            params.push(filter.priority);
        }

        sql += `ORDER BY rank ASC, id ASC`;
        return getExecutor(tx).selectAll(sql, params);
    }
};
