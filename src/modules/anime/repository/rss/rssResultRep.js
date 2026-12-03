import { dateFormatForDB } from '#utils/dateUtil.js';

const dbName = 'anime';

const INSERT_COLUMNS = ['pid', 'title', 'torrent', 'pub_date', 'tracker', 'episode', 'sort'];
const BATCH_INSERT_PARAMS_LIMIT = 500;

async function insertAny(results) {
    if (__isEmptyArray(results)) {
        return { rows: 0 };
    }
    const valueSql = '(?, ?, ?, ?, ?, ?, ?)';
    const sql = `INSERT OR IGNORE INTO rss_result(${INSERT_COLUMNS.join(',')}) VALUES${results.map(_ => valueSql).join(',')}`;
    const values = results.flatMap(result => ([result.pid, result.title, result.torrent, dateFormatForDB(result.pubDate), result.tracker, result.episode, result.sort]));
    return __sqliteDB.insert(sql, values, null, dbName);
}

/**
 * RSS 抓取条目结果仓储服务
 */
export default {
    /**
     * 插入单条 RSS 抓取条目
     * @param {Object} result - 条目数据
     * @param {number} result.pid - 订阅 ID
     * @param {string} result.title - 资源标题
     * @param {string} result.torrent - 磁力链或种子 Hash
     * @param {Date|string} result.pubDate - 发布时间
     * @param {string} [result.tracker] - 关联 Tracker ID 字符串
     * @param {string|number} [result.episode] - 话数
     * @param {number} [result.sort] - 排序权值
     * @returns {Promise<ExecResult>}
     */
    insertOne: (result) => insertAny([result]),

    /**
     * 批量插入 RSS 抓取条目列表
     * @param {Array<any>} resultArr - 条目数组
     * @returns {Promise<{ rows: number }>}
     */
    insertMany: async (resultArr) => {
        const fullBatchSize = Math.floor(BATCH_INSERT_PARAMS_LIMIT / INSERT_COLUMNS.length);
        let totalInserted = 0;
        for (let i = 0; i < resultArr.length; i += fullBatchSize) {
            const batch = resultArr.slice(i, i + fullBatchSize);
            const { rows } = await insertAny(batch);
            totalInserted += rows;
        }
        return { rows: totalInserted };
    },

    /**
     * 更新单条抓取条目
     * @param {Object} result - 条目数据
     * @param {number} result.id - 条目 ID
     * @param {string} result.title - 标题
     * @param {string} result.torrent - 种子
     * @param {Date|string} result.pubDate - 发布时间
     * @param {string} result.tracker - Tracker
     * @param {string|number} result.episode - 集数
     * @param {number} result.sort - 排序权值
     * @returns {Promise<ExecResult>}
     */
    updateOne: (result) => {
        const sql = "UPDATE rss_result SET title=?,torrent=?,pub_date=?,tracker=?,episode=?, sort=? WHERE id=?";
        return __sqliteDB.update(sql, [result.title, result.torrent, result.pubDate, result.tracker, result.episode, result.sort, result.id], null, dbName);
    },

    /**
     * 物理删除指定条目
     * @param {number} id - 条目 ID
     * @returns {Promise<ExecResult>}
     */
    deleteOneById: (id) => {
        const sql = "DELETE FROM rss_result WHERE id = ?";
        return __sqliteDB.delete(sql, [id], null, dbName);
    },

    /**
     * 根据订阅 ID 删除其下所有结果
     * @param {number} pid - 订阅 ID
     * @param {TransactionDB} [transactionDB] - 可选的事务句柄
     * @returns {Promise<ExecResult>}
     */
    deleteByPid: (pid, transactionDB) => {
        const sql = 'DELETE FROM rss_result WHERE pid = ?';
        const db = transactionDB || __sqliteDB;
        return db.delete(sql, [pid], null, dbName);
    },

    /**
     * 批量根据订阅 ID 列表删除结果条目
     * @param {number[]} pids - 订阅 ID 列表
     * @param {TransactionDB} [transactionDB] - 可选的事务句柄
     * @returns {Promise<ExecResult|void>}
     */
    deleteByPids: (pids, transactionDB) => {
        if (__isEmptyArray(pids)) return Promise.resolve();
        const sql = `DELETE FROM rss_result WHERE pid IN (${pids.map(_ => "?").join(",")})`;
        const db = transactionDB || __sqliteDB;
        return db.delete(sql, pids, null, dbName);
    },

    /**
     * 逻辑隐藏或显示指定结果条目
     * @param {number} id - 条目 ID
     * @param {number} hide - 隐藏值 (0 或 1)
     * @returns {Promise<ExecResult>}
     */
    fakeDeleteOneById: (id, hide) => {
        const sql = "UPDATE rss_result SET hide = ? WHERE id = ?";
        return __sqliteDB.update(sql, [hide, id], null, dbName);
    },

    /**
     * 查询条目用于创建下载任务
     * @param {number} id - 条目 ID
     * @param {number} pid - 订阅 ID
     * @returns {Promise<{ id: number, pid: number, torrent: string, tracker: string }|null>}
     */
    selectOneForTaskByIdAndPid: (id, pid) => {
        const sql = 'SELECT id, pid, torrent, tracker FROM rss_result WHERE id=? AND pid=?';
        return __sqliteDB.selectOne(sql, [id, pid], null, dbName);
    },

    /**
     * 查询条目标题
     * @param {number} id - 条目 ID
     * @returns {Promise<{ title: string }|null>}
     */
    selectResultTitleById: (id) => {
        const sql = 'SELECT title FROM rss_result WHERE id=?';
        return __sqliteDB.selectOne(sql, [id], null, dbName);
    },

    /**
     * 查询指定订阅下的所有抓取条目（按集数序号降序）
     * @param {number} pid - 订阅 ID
     * @param {boolean} [onlyVisible=false] - 仅查询可见的结果
     * @returns {Promise<QueryResult<{ id: number, pid: number, title: string, torrent: string, pubDate: string, tracker: string, episode: string, hide: number, sort: number }>>}
     */
    selectRssResultsByPid: (pid, onlyVisible = false) => {
        const sql = `SELECT id, pid, title,torrent,pub_date,tracker,episode,hide,sort FROM rss_result WHERE pid=?${onlyVisible ? ' AND hide=0' : ''} ORDER BY sort DESC`;
        return __sqliteDB.selectAll(sql, [pid], null, dbName);
    },

    /**
     * 查询指定订阅下所有抓取条目（按 ID 降序限制条数）
     * @param {number} pid - 订阅 ID
     * @param {number} limit - 最大返回条数
     * @returns {Promise<QueryResult<{ id: number, pid: number, title: string, torrent: string, pubDate: string, tracker: string, episode: string, hide: number, sort: number }>>}
     */
    selectRssResultsByPidWithLimit: (pid, limit) => {
        const sql = `SELECT id, pid, title, torrent, pub_date,tracker,episode,hide,sort FROM rss_result WHERE pid=? ORDER BY id DESC LIMIT ?`;
        return __sqliteDB.selectAll(sql, [pid, limit], null, dbName);
    },

    /**
     * 查询待执行本地小模型集数兜底的 RSS 结果记录（episode 为空或 '-' 且 ai_status = 0、未隐藏）
     * @param {number} [limit=20] - 单批上限
     * @returns {Promise<QueryResult<{ id: number, pid: number, title: string, episode: string, sort: number, aiStatus: number }>>}
     */
    selectPendingAiUnresolved: (limit = 20) => {
        const sql = "SELECT id, pid, title, episode, sort, ai_status FROM rss_result " +
            "WHERE (episode = '-' OR episode IS NULL OR episode = '') AND ai_status = 0 AND hide = 0 " +
            "ORDER BY id DESC LIMIT ?";
        return __sqliteDB.selectAll(sql, [limit], null, dbName);
    },

    /**
     * 查询指定订阅下最近已成功识别的集数样本（用于推断补零宽度）
     * @param {number} pid - 订阅 ID
     * @param {number} [limit=10] - 样本条数
     * @returns {Promise<QueryResult<{ episode: string }>>}
     */
    selectRecentEpisodesByPid: (pid, limit = 10) => {
        const sql = "SELECT episode FROM rss_result " +
            "WHERE pid = ? AND episode IS NOT NULL AND episode != '-' AND episode != '' " +
            "ORDER BY id DESC LIMIT ?";
        return __sqliteDB.selectAll(sql, [pid, limit], null, dbName);
    },

    /**
     * 回填本地小模型对 RSS 结果的集数解析结果与防重标记
     * @param {number} id - 结果 ID
     * @param {{ episode?: string|null, sort?: number|null, aiStatus: number }} payload
     * @returns {Promise<ExecResult>}
     */
    updateAiEpisodeResult: (id, payload) => {
        if (__isNotBlank(payload.episode)) {
            const sql = 'UPDATE rss_result SET episode = ?, sort = ?, ai_status = ? WHERE id = ?';
            return __sqliteDB.update(sql, [String(payload.episode), payload.sort ?? 0, payload.aiStatus, id], null, dbName);
        }
        const sql = 'UPDATE rss_result SET ai_status = ? WHERE id = ?';
        return __sqliteDB.update(sql, [payload.aiStatus, id], null, dbName);
    }
};