const dbName = 'media';

/**
 * 媒体视频标签 (Tags) 数据访问仓库
 */
export default {
    /**
     * 根据标签名称查询单条标签
     * @param {string} tag - 标签文本
     * @returns {Promise<{ id: number, name: string }|null>}
     */
    selectOneByName: tag => {
        const sql = 'SELECT id, name FROM tags WHERE name=?';
        return __sqliteDB.selectOne(sql, [tag], null, dbName);
    },

    /**
     * 根据标签名称数组批量查询对应的标签 ID 列表
     * @param {string[]} names - 标签名称数组
     * @returns {Promise<number[]>}
     */
    selectIdsByNames: async names => {
        if (__isEmptyArray(names)) return [];
        const placeholders = names.map(() => '?').join(',');
        const sql = `SELECT id FROM tags WHERE name IN (${placeholders})`;
        const { data } = await __sqliteDB.selectAll(sql, names, null, dbName);
        return (data || []).map(d => d.id);
    },

    /**
     * 插入一个新标签
     * @param {string} tag - 标签文本
     * @returns {Promise<ExecResult>}
     */
    insertOne: tag => {
        const sql = 'INSERT INTO tags(name) VALUES(?)';
        return __sqliteDB.insert(sql, [tag], null, dbName);
    },

    /**
     * 清理无任何视频引用的孤儿标签
     * @returns {Promise<ExecResult>}
     */
    deleteUnusedTags: () => {
        const sql = 'DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM video_tag_map vtm WHERE vtm.tag_id = tags.id)';
        return __sqliteDB.delete(sql, [], null, dbName);
    }
};