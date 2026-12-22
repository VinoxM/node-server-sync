import { LRUCache } from "#core/infra/extendMap.js";
import { FAILED_TASK_STATUS } from "#modules/anime/constants/rssTaskStatusConst.js";

const dbName = 'anime';

const taskCache = new LRUCache(100);
// 任意写入完成后递增，阻止此前发出的查询回填旧数据。
let taskCacheVersion = 0;

function invalidateTaskCacheById(id) {
    taskCacheVersion += 1;
    taskCache.delete(String(id));
}

function invalidateTaskCacheByUUID(uuid) {
    taskCacheVersion += 1;
    // LRUCache 的迭代值是内部包装，须通过 get 获取实际缓存值。
    for (const key of taskCache.keys()) {
        if (taskCache.get(key)?.uuid === uuid) taskCache.delete(key);
    }
}

function invalidateTaskCacheByHash(hash) {
    taskCacheVersion += 1;
    const target = typeof hash === 'string' ? hash.trim().toLowerCase() : null;
    if (!target) return;
    for (const key of taskCache.keys()) {
        const cachedHash = taskCache.get(key)?.hash;
        if (typeof cachedHash === 'string' && cachedHash.toLowerCase() === target) {
            taskCache.delete(key);
        }
    }
}

function getFromCache(ids) {
    const excludes = [];
    const results = [];
    Array.from(ids).forEach(id => {
        const cached = taskCache.get(String(id));
        if (cached) {
            results.push({ id, ...cached });
        } else {
            excludes.push(id);
        }
    });
    return { excludes, results };
}

function saveCache(results) {
    const arr = Array.from(results).filter(r => Boolean(r.hash));
    arr.forEach(res => {
        const { id, ...val } = res;
        taskCache.set(String(id), val);
    });
}

const BASE_TASK_SELECT = 'SELECT id, rss_subs_id AS rssSubsId, rss_result_id AS rssResultId, ' +
    'torrent_uuid AS uuid, torrent_hash AS hash, status, error_message AS errorMessage, ' +
    'create_time AS createTime, update_time AS updateTime FROM rss_torrent_task ';

/**
 * RSS 种子下载任务持久化仓储服务
 */
export default {
    /**
     * 根据订阅 ID 查询关联的种子下载任务列表
     * @param {number} subsId - 订阅 ID
     * @returns {Promise<QueryResult<{ id: number, rssSubsId: number, rssResultId: number, status: string }>>}
     */
    selectBySubsId: (subsId) => {
        const sql = 'SELECT id, rss_subs_id, rss_result_id, status FROM rss_torrent_task ' +
            'WHERE rss_subs_id = ?';
        return __sqliteDB.selectAll(sql, [subsId], null, dbName);
    },

    /**
     * 根据订阅 ID 查询任务列表及关联的抓取结果条目详细信息
     * @param {number} subsId - 订阅 ID
     * @returns {Promise<QueryResult<{ id: number, rssSubsId: number, rssResultId: number, status: string, errorMessage: string|null, title: string, episode: string, pubDate: string, hide: number }>>}
     */
    selectBySubsIdWithResultExists: (subsId) => {
        const sql = 'SELECT rtt.id, rtt.rss_subs_id, rtt.rss_result_id, rtt.status, rtt.error_message, rtt.create_time, rtt.update_time, rr.title, rr.episode, rr.pub_date, rr.hide ' +
            'FROM rss_torrent_task rtt ' +
            'LEFT JOIN rss_result rr ON rr.id=rtt.rss_result_id ' +
            'WHERE rtt.rss_subs_id = ?';
        return __sqliteDB.selectAll(sql, [subsId], null, dbName);
    },

    /**
     * 检查抓取结果是否已经创建过下载任务
     * @param {number} rssResultId - 抓取结果 ID
     * @returns {Promise<boolean>}
     */
    selectExistsByResultId: async (rssResultId) => {
        const sql = 'SELECT COUNT(id) count FROM rss_torrent_task WHERE rss_result_id=?';
        return __sqliteDB.selectOne(sql, [rssResultId], null, dbName).then(data => (data?.count ?? 0) > 0);
    },

    /**
     * 根据抓取结果 ID 查询已关联的完整任务记录（供重复添加识别与 FAILED 原地重试）
     * @param {number} rssResultId - 抓取结果 ID
     * @returns {Promise<{ id: number, rssSubsId: number, rssResultId: number, uuid: string|null, hash: string|null, status: string, errorMessage: string|null, createTime: any, updateTime: any }|null>}
     */
    selectByResultId: (rssResultId) => {
        const sql = BASE_TASK_SELECT + 'WHERE rss_result_id = ? LIMIT 1';
        return __sqliteDB.selectOne(sql, [rssResultId], null, dbName);
    },

    /**
     * 统计全局失败/解析失败的下载任务数量（用于管理端外层异常角标与概览卡片）
     * @returns {Promise<number>}
     */
    selectFailedCount: async () => {
        const placeholders = FAILED_TASK_STATUS.map(() => '?').join(', ');
        const sql = `SELECT COUNT(*) AS count FROM rss_torrent_task WHERE status IN (${placeholders})`;
        return __sqliteDB.selectOne(sql, FAILED_TASK_STATUS, null, dbName).then(data => data?.count ?? 0);
    },

    /**
     * 根据任务主键 ID 查询完整任务记录
     * @param {number} id - 任务 ID
     * @returns {Promise<{ id: number, rssSubsId: number, rssResultId: number, uuid: string|null, hash: string|null, status: string, errorMessage: string|null, createTime: any, updateTime: any }|null>}
     */
    selectById: (id) => {
        const sql = BASE_TASK_SELECT + 'WHERE id = ?';
        return __sqliteDB.selectOne(sql, [id], null, dbName);
    },

    /**
     * 根据种子 InfoHash 查询任务记录（优先取最新一条）
     * @param {string} hash - 种子 InfoHash
     * @returns {Promise<{ id: number, rssSubsId: number, rssResultId: number, uuid: string|null, hash: string|null, status: string, errorMessage: string|null, createTime: any, updateTime: any }|null>}
     */
    selectByHash: (hash) => {
        const sql = BASE_TASK_SELECT + 'WHERE LOWER(torrent_hash) = LOWER(?) ORDER BY id DESC LIMIT 1';
        return __sqliteDB.selectOne(sql, [String(hash).trim()], null, dbName);
    },

    /**
     * 根据任务 UUID 查询任务记录（兼容旧回调过渡期）
     * @param {string} uuid - qBittorrent 任务 UUID
     * @returns {Promise<{ id: number, rssSubsId: number, rssResultId: number, uuid: string|null, hash: string|null, status: string, errorMessage: string|null, createTime: any, updateTime: any }|null>}
     */
    selectByUUID: (uuid) => {
        const sql = BASE_TASK_SELECT + 'WHERE torrent_uuid = ?';
        return __sqliteDB.selectOne(sql, [uuid], null, dbName);
    },

    /**
     * 按任务状态查询全部任务列表（供轮询巡检 DOWNLOADING 任务）
     * @param {string} status - 任务状态枚举
     * @returns {Promise<QueryResult<{ id: number, rssSubsId: number, rssResultId: number, uuid: string|null, hash: string|null, status: string, errorMessage: string|null, createTime: any, updateTime: any }>>}
     */
    selectByStatus: (status) => {
        const sql = BASE_TASK_SELECT + 'WHERE status = ? ORDER BY id ASC';
        return __sqliteDB.selectAll(sql, [status], null, dbName);
    },

    /**
     * 查询停留在指定状态超过阈值的超时/僵尸任务（如卡在 RESOLVING）
     * @param {string} status - 任务状态枚举
     * @param {Date} beforeTime - 截止时间戳
     * @returns {Promise<QueryResult<{ id: number, rssSubsId: number, rssResultId: number, uuid: string|null, hash: string|null, status: string, errorMessage: string|null, createTime: any, updateTime: any }>>}
     */
    selectStaleByStatus: (status, beforeTime) => {
        const sql = BASE_TASK_SELECT + 'WHERE status = ? AND update_time IS NOT NULL AND update_time < ? ORDER BY id ASC';
        return __sqliteDB.selectAll(sql, [status, beforeTime], null, dbName);
    },

    /**
     * 插入一条新的下载任务记录
     * @param {Object} rssTask - 任务数据
     * @param {number} rssTask.rssSubsId - 订阅 ID
     * @param {number} rssTask.resultId - 抓取条目 ID
     * @param {string} [rssTask.uuid] - 兼容旧版客户端任务 UUID
     * @param {string} [rssTask.hash] - 种子 InfoHash
     * @param {string} [rssTask.status='0'] - 任务状态
     * @param {string|null} [rssTask.errorMessage=null] - 任务级错误信息
     * @param {TransactionDB} [transactionDB] - 可选的事务句柄
     * @returns {Promise<ExecResult>}
     */
    insertOne: (rssTask, transactionDB) => {
        const now = new Date();
        const normalizedHash = typeof rssTask.hash === 'string' && rssTask.hash.trim() ? rssTask.hash.trim().toLowerCase() : null;
        const sql = 'INSERT INTO rss_torrent_task (rss_subs_id, rss_result_id, torrent_uuid, torrent_hash, status, error_message, create_time, update_time) VALUES (?,?,?,?,?,?,?,?)';
        const params = [
            rssTask.rssSubsId,
            rssTask.resultId,
            rssTask.uuid ?? null,
            normalizedHash,
            rssTask.status ?? '0',
            rssTask.errorMessage ?? null,
            now,
            now
        ];
        return (transactionDB || __sqliteDB).insert(sql, params, null, dbName);
    },

    /**
     * 基于主键 ID 的原子 CAS 状态抢占（防止轮询与回调并发重复触发）
     * @param {number} id - 任务 ID
     * @param {string} fromStatus - 预期前置状态
     * @param {string} toStatus - 目标状态
     * @param {string|null} [errorMessage=null] - 可选错误信息
     * @returns {Promise<ExecResult>} rows === 1 表示抢占成功
     */
    casUpdateStatusById: async (id, fromStatus, toStatus, errorMessage = null) => {
        const sql = 'UPDATE rss_torrent_task SET status = ?, error_message = ?, update_time = ? WHERE id = ? AND status = ?';
        const result = await __sqliteDB.update(sql, [toStatus, errorMessage, new Date(), id, fromStatus], null, dbName);
        if (result.rows > 0) invalidateTaskCacheById(id);
        return result;
    },

    /**
     * 基于 InfoHash 的原子 CAS 状态抢占
     * @param {string} hash - 种子 InfoHash
     * @param {string} fromStatus - 预期前置状态
     * @param {string} toStatus - 目标状态
     * @param {string|null} [errorMessage=null] - 可选错误信息
     * @returns {Promise<ExecResult>} rows === 1 表示抢占成功
     */
    casUpdateStatusByHash: async (hash, fromStatus, toStatus, errorMessage = null) => {
        const normalized = String(hash).trim().toLowerCase();
        const sql = 'UPDATE rss_torrent_task SET status = ?, error_message = ?, update_time = ? WHERE LOWER(torrent_hash) = ? AND status = ?';
        const result = await __sqliteDB.update(sql, [toStatus, errorMessage, new Date(), normalized, fromStatus], null, dbName);
        if (result.rows > 0) invalidateTaskCacheByHash(normalized);
        return result;
    },

    /**
     * 根据 InfoHash 更新任务状态
     * @param {string} hash - 种子 InfoHash
     * @param {string} status - 目标状态
     * @param {string|null} [errorMessage=null] - 错误信息
     * @returns {Promise<ExecResult>}
     */
    updateStatusByHash: async (hash, status, errorMessage = null) => {
        const normalized = String(hash).trim().toLowerCase();
        const sql = 'UPDATE rss_torrent_task SET status = ?, error_message = ?, update_time = ? WHERE LOWER(torrent_hash) = ?';
        const result = await __sqliteDB.update(sql, [status, errorMessage, new Date(), normalized], null, dbName);
        invalidateTaskCacheByHash(normalized);
        return result;
    },

    /**
     * 根据 UUID 更新任务状态（过渡期兼容）
     * @param {string} uuid - 任务 UUID
     * @param {string} status - 目标状态
     * @param {string|null} [errorMessage=null] - 错误信息
     * @returns {Promise<ExecResult>}
     */
    updateStatusByUUID: async (uuid, status, errorMessage = null) => {
        const sql = 'UPDATE rss_torrent_task SET status = ?, error_message = ?, update_time = ? WHERE torrent_uuid = ?';
        const result = await __sqliteDB.update(sql, [status, errorMessage, new Date(), uuid], null, dbName);
        invalidateTaskCacheByUUID(uuid);
        return result;
    },

    /**
     * 重试任务时原子更新任务状态、Hash、UUID 与错误信息（支持可选状态白名单 CAS 保护）
     * @param {number} id - 任务 ID
     * @param {{ hash?: string|null, uuid?: string|null, status: string, errorMessage?: string|null, expectedStatuses?: string[] }} payload
     * @returns {Promise<ExecResult>}
     */
    updateTaskOnRetry: async (id, { hash = null, uuid = null, status, errorMessage = null, expectedStatuses = null }) => {
        const normalizedHash = typeof hash === 'string' && hash.trim() ? hash.trim().toLowerCase() : null;
        const params = [normalizedHash, uuid ?? null, status, errorMessage ?? null, new Date(), id];
        let sql = 'UPDATE rss_torrent_task SET torrent_hash = ?, torrent_uuid = ?, status = ?, error_message = ?, update_time = ? WHERE id = ?';
        if (Array.isArray(expectedStatuses) && expectedStatuses.length > 0) {
            sql += ` AND status IN (${expectedStatuses.map(() => '?').join(', ')})`;
            params.push(...expectedStatuses);
        }
        const result = await __sqliteDB.update(sql, params, null, dbName);
        if (result.rows > 0) {
            invalidateTaskCacheById(id);
            if (normalizedHash) invalidateTaskCacheByHash(normalizedHash);
        }
        return result;
    },

    /**
     * 根据主键 ID 更新任务状态
     * @param {number} id - 任务 ID
     * @param {string} status - 目标状态
     * @param {string|null} [errorMessage=null] - 错误信息
     * @returns {Promise<ExecResult>}
     */
    updateStatusById: async (id, status, errorMessage = null) => {
        const sql = 'UPDATE rss_torrent_task SET status = ?, error_message = ?, update_time = ? WHERE id = ?';
        const result = await __sqliteDB.update(sql, [status, errorMessage, new Date(), id], null, dbName);
        invalidateTaskCacheById(id);
        return result;
    },

    /**
     * 更新任务关联的种子 Hash
     * @param {number} id - 任务 ID
     * @param {string} hash - 种子 Hash
     * @returns {Promise<ExecResult>}
     */
    updateTaskHashById: async (id, hash) => {
        const normalized = typeof hash === 'string' ? hash.trim().toLowerCase() : hash;
        const sql = 'UPDATE rss_torrent_task SET torrent_hash = ?, update_time = ? WHERE id = ?';
        const result = await __sqliteDB.update(sql, [normalized, new Date(), id], null, dbName);
        invalidateTaskCacheById(id);
        return result;
    },

    /**
     * 根据 ID 列表批量查询任务信息（带 LRU 缓存，写入成功后失效）
     * @param {number[]} ids - 任务 ID 列表
     * @returns {Promise<Array<{ id: number, hash: string, uuid: string, status: string }>>}
     */
    selectByIds: async (ids) => {
        const { results, excludes } = getFromCache(ids);
        if (excludes.length > 0) {
            const version = taskCacheVersion;
            const sql = 'SELECT id,torrent_hash AS hash,torrent_uuid AS uuid, status FROM rss_torrent_task WHERE id IN (' + new Array(excludes.length).fill('?').join(',') + ')';
            const data = await __sqliteDB.selectAll(sql, excludes, null, dbName).then(({ data }) => data);
            if (data.length > 0) {
                if (version === taskCacheVersion) saveCache(data);
                results.push(...data);
            }
        }
        return results;
    },

    /**
     * 查询单条任务的状态、Hash 与 UUID
     * @param {number} id - 任务 ID
     * @returns {Promise<{ id: number, status: string, hash: string, uuid: string }|null>}
     */
    selectOneStatusById: id => {
        const sql = 'SELECT id, status, torrent_hash hash, torrent_uuid uuid FROM rss_torrent_task WHERE id=?';
        return __sqliteDB.selectOne(sql, [id], null, dbName);
    },

    /**
     * 物理删除指定任务记录
     * @param {number} id - 任务 ID
     * @returns {Promise<ExecResult>}
     */
    deleteOneById: async id => {
        const sql = 'DELETE FROM rss_torrent_task WHERE id=?';
        const result = await __sqliteDB.delete(sql, [id], null, dbName);
        invalidateTaskCacheById(id);
        return result;
    }
};
