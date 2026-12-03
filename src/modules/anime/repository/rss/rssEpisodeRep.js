import {
    EPISODE_FAILED_AI_STATUS,
    EPISODE_FAILED_REASON,
    EPISODE_FAILED_STATUS,
    EPISODE_STATUS,
    UNRESOLVED_FAILED_EPISODE_STATUS
} from "#modules/anime/constants/rssTaskStatusConst.js";

const dbName = 'anime';

/**
 * 番剧 RSS 剧集与异常集数仓储服务
 */
export default {
    /* ================= 正常剧集 ================= */

    /**
     * 根据主键 ID 查询剧集存储链接与状态
     * @param {number} id - 主键 ID
     * @returns {Promise<{ link: string, status: string }|null>}
     */
    selectOneById: (id) => {
        const sql = 'SELECT minio_link link, status FROM rss_episode WHERE id=?';
        return __sqliteDB.selectOne(sql, [id], null, dbName);
    },

    /**
     * 根据订阅 ID 与集数查询单条剧集记录
     * @param {number} subsId - 订阅 ID
     * @param {number|string} episode - 集数
     * @returns {Promise<{ id: number, rssTaskId: number, rssSubsId: number, episode: string, minioLink: string, status: string }|null>}
     */
    selectOneBySubsIdAndEpisode: (subsId, episode) => {
        const sql = 'SELECT id, rss_task_id, rss_subs_id, episode, minio_link, status FROM rss_episode WHERE rss_subs_id = ? AND episode = ?';
        return __sqliteDB.selectOne(sql, [subsId, String(episode)], null, dbName);
    },

    /**
     * 查询指定订阅下最近已入库的有效集数样本（供小模型消歧双集号与对齐补零宽度）
     * @param {number} subsId - 订阅 ID
     * @param {number} [limit=10] - 样本条数
     * @returns {Promise<QueryResult<{ episode: string }>>}
     */
    selectRecentEpisodesBySubsId: (subsId, limit = 10) => {
        const sql = 'SELECT episode FROM rss_episode WHERE rss_subs_id = ? AND status != ? ORDER BY id DESC LIMIT ?';
        return __sqliteDB.selectAll(sql, [subsId, EPISODE_STATUS.FAILED, limit], null, dbName);
    },

    /**
     * 查询指定订阅关联的全部剧集列表
     * @param {number} subsId - rss_subscribe 主键 ID
     * @returns {Promise<QueryResult<{ id: number, rssSubsId: number, rssTaskId: number, episode: number, link: string, status: string, taskStatus: string }>>}
     */
    selectBySubsId: (subsId) => {
        const sql = 'SELECT re.id, re.rss_subs_id, re.rss_task_id, re.episode, re.minio_link link, re.status status, rtt.status taskStatus ' +
            'FROM rss_episode re ' +
            'LEFT JOIN rss_torrent_task rtt on rtt.id=re.rss_task_id ' +
            'WHERE re.rss_subs_id=?';
        return __sqliteDB.selectAll(sql, [subsId], null, dbName);
    },

    /**
     * 检查某订阅下指定集数是否已存在有效记录（排除此前上传失败的 FAILED 占位行，避免重试死锁）
     * @param {number} subsId - 订阅 ID
     * @param {number|string} episode - 集数/话数
     * @returns {Promise<boolean>}
     */
    selectExistsBySubsIdAndEpisode: async (subsId, episode) => {
        const sql = 'SELECT COUNT(1) as count FROM rss_episode WHERE rss_subs_id = ? AND episode = ? AND status != ?';
        return __sqliteDB.selectOne(sql, [subsId, String(episode), EPISODE_STATUS.FAILED], null, dbName).then(data => (data?.count ?? 0) > 0);
    },

    /**
     * 插入或覆写一条 PREPARED 剧集记录（仅允许覆写此前 status = FAILED 的占位记录，防冲突同时消除重试死锁）
     * @param {Object} rssEpisode - 剧集数据
     * @param {number} rssEpisode.rssTaskId - 关联任务 ID
     * @param {number} rssEpisode.rssSubsId - 关联订阅 ID
     * @param {number|string} rssEpisode.episode - 集数
     * @param {string} rssEpisode.minioLink - 对象存储链接
     * @param {string} [rssEpisode.status='0'] - 状态
     * @param {TransactionDB} [transactionDB] - 可选的事务句柄
     * @returns {Promise<{ rows: number, lastId?: number }>}
     */
    upsertPreparedEpisode: async (rssEpisode, transactionDB) => {
        const db = transactionDB || __sqliteDB;
        const epStr = String(rssEpisode.episode);
        const sql = 'INSERT INTO rss_episode (rss_task_id, rss_subs_id, episode, minio_link, status) VALUES (?,?,?,?,?) ' +
            'ON CONFLICT(rss_subs_id, episode) DO UPDATE SET ' +
            'rss_task_id = excluded.rss_task_id, minio_link = excluded.minio_link, status = excluded.status ' +
            'WHERE rss_episode.status = ?';
        const params = [
            rssEpisode.rssTaskId,
            rssEpisode.rssSubsId,
            epStr,
            rssEpisode.minioLink,
            rssEpisode.status ?? EPISODE_STATUS.PREPARED,
            EPISODE_STATUS.FAILED
        ];
        const res = await db.insert(sql, params, null, dbName);
        if (res.rows > 0) {
            const row = await db.selectOne(
                'SELECT id FROM rss_episode WHERE rss_subs_id = ? AND episode = ?',
                [rssEpisode.rssSubsId, epStr],
                null,
                dbName
            );
            return { rows: res.rows, lastId: row?.id ?? res.lastId };
        }
        return res;
    },

    /**
     * 插入一条剧集记录（保留兼容，内部委托至防死锁的 upsertPreparedEpisode）
     * @param {Object} rssEpisode - 剧集数据
     * @param {TransactionDB} [transactionDB] - 可选的事务句柄
     * @returns {Promise<{ rows: number, lastId?: number }>}
     */
    insertOne: (rssEpisode, transactionDB) => {
        const db = transactionDB || __sqliteDB;
        const sql = 'INSERT INTO rss_episode (rss_task_id, rss_subs_id, episode, minio_link, status) SELECT ?,?,?,?,? WHERE NOT EXISTS (' +
            'SELECT 1 FROM rss_episode WHERE rss_subs_id = ? AND episode = ?)';
        const params = [
            rssEpisode.rssTaskId,
            rssEpisode.rssSubsId,
            String(rssEpisode.episode),
            rssEpisode.minioLink,
            rssEpisode.status ?? EPISODE_STATUS.PREPARED,
            rssEpisode.rssSubsId,
            String(rssEpisode.episode)
        ];
        return db.insert(sql, params, null, dbName);
    },

    /**
     * 修改剧集状态
     * @param {number} id - 剧集 ID
     * @param {string} status - 目标状态
     * @returns {Promise<ExecResult>}
     */
    updateStatusById: (id, status) => {
        const sql = 'UPDATE rss_episode SET status = ? WHERE id = ?';
        return __sqliteDB.update(sql, [status, id], null, dbName);
    },

    /**
     * 物理删除剧集记录
     * @param {number} id - 剧集 ID
     * @returns {Promise<ExecResult>}
     */
    deleteOneById: (id) => {
        const sql = 'DELETE FROM rss_episode WHERE id=?';
        return __sqliteDB.delete(sql, [id], null, dbName);
    },

    /**
     * 查询指定订阅下已就绪可播放的剧集播放列表
     * @param {number} rssSubsId - 订阅 ID
     * @returns {Promise<QueryResult<{ minioLink: string, episode: number }>>}
     */
    selectSourceBySubsIdAndEpisode: async (rssSubsId) => {
        const sql = `SELECT re.minio_link, re.episode `
            + `FROM rss_episode re `
            + `INNER JOIN rss_subscribe rs ON rs.id=re.rss_subs_id `
            + `WHERE re.rss_subs_id=? AND re.status=? AND re.minio_link IS NOT NULL`;
        return __sqliteDB.selectAll(sql, [rssSubsId, EPISODE_STATUS.COMPLETE], null, dbName);
    },

    /**
     * 批量查询指定 (rss_subs_id, episode) 组合中已就绪可播放的剧集列表
     * @param {Array<{ rssSubsId: number, episode: string }>} pairs - 订阅 ID 与集数组合列表
     * @returns {Promise<QueryResult<{ rssSubsId: number, episode: string }>>}
     */
    selectPlayableEpisodesByPairs: async (pairs) => {
        if (__isEmptyArray(pairs)) {
            return { rows: 0, data: [] };
        }
        const placeholders = pairs.map(() => '(?, ?)').join(',');
        const params = [EPISODE_STATUS.COMPLETE];
        for (const { rssSubsId, episode } of pairs) {
            params.push(rssSubsId, String(episode));
        }
        const sql = `SELECT rss_subs_id, episode `
            + `FROM rss_episode `
            + `WHERE status=? AND minio_link IS NOT NULL AND minio_link != '' `
            + `AND (rss_subs_id, episode) IN (VALUES ${placeholders})`;
        return __sqliteDB.selectAll(sql, params, null, dbName);
    },

    /* ================= 失败/异常剧集 ================= */

    /**
     * 查询单个异常剧集详情
     * @param {number} id - 异常记录 ID
     * @returns {Promise<{ id: number, rssTaskId: number, rssSubsId: number, episode: string|null, minioLink: string|null, rootPath: string, fileName: string, status: string, reason: string, errorMessage: string|null, retryCount: number, aiEpisode: string|null, aiStatus: number, createTime: any, updateTime: any }|null>}
     */
    selectOneFailedById: id => {
        const sql = 'SELECT id, rss_task_id, rss_subs_id, episode, minio_link, root_path, file_name, ' +
            'status, reason, error_message, retry_count, ai_episode, ai_status, create_time, update_time ' +
            'FROM rss_episode_failed WHERE id=?';
        return __sqliteDB.selectOne(sql, [id], null, dbName);
    },

    /**
     * 查询指定订阅下的全部异常剧集列表
     * @param {number} subsId - 订阅 ID
     * @returns {Promise<QueryResult<any>>}
     */
    selectFailedBySubsId: (subsId) => {
        const sql = 'SELECT re.id, re.rss_subs_id, re.rss_task_id, re.episode, re.status, re.reason, ' +
            're.error_message, re.retry_count, re.ai_episode, re.ai_status, re.create_time, re.update_time, ' +
            're.file_name, re.root_path, re.minio_link AS link, rtt.status taskStatus ' +
            'FROM rss_episode_failed re ' +
            'LEFT JOIN rss_torrent_task rtt on rtt.id=re.rss_task_id ' +
            'WHERE re.rss_subs_id=?';
        return __sqliteDB.selectAll(sql, [subsId], null, dbName);
    },

    /**
     * 幂等写入/更新一条解析失败剧集记录（按 (rss_task_id, file_name) UPSERT，避免重复解析产生脏记录）
     * @param {Object} rssEpisodeFailed - 异常数据
     * @param {number} rssEpisodeFailed.rssTaskId - 关联任务 ID
     * @param {number} rssEpisodeFailed.rssSubsId - 关联订阅 ID
     * @param {number|string|null} [rssEpisodeFailed.episode] - 尝试解析的集数
     * @param {string|null} [rssEpisodeFailed.minioLink] - 目标链接
     * @param {string} rssEpisodeFailed.rootPath - 本地根路径
     * @param {string} rssEpisodeFailed.fileName - 文件名
     * @param {string} [rssEpisodeFailed.status='0'] - 处理状态 (EPISODE_FAILED_STATUS)
     * @param {string} [rssEpisodeFailed.reason='0'] - 失败原因 (EPISODE_FAILED_REASON)
     * @param {string|null} [rssEpisodeFailed.errorMessage] - 详细错误信息
     * @param {TransactionDB} [transactionDB] - 可选的事务句柄
     * @returns {Promise<ExecResult>}
     */
    insertOneFailed: (rssEpisodeFailed, transactionDB) => {
        const now = new Date();
        const sql = 'INSERT INTO rss_episode_failed (' +
            'rss_task_id, rss_subs_id, episode, minio_link, root_path, file_name, ' +
            'status, reason, error_message, retry_count, ai_episode, ai_status, create_time, update_time' +
            ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
            'ON CONFLICT(rss_task_id, file_name) DO UPDATE SET ' +
            'episode = COALESCE(excluded.episode, rss_episode_failed.episode), ' +
            'minio_link = COALESCE(excluded.minio_link, rss_episode_failed.minio_link), ' +
            'root_path = excluded.root_path, ' +
            'status = excluded.status, ' +
            'reason = excluded.reason, ' +
            'error_message = excluded.error_message, ' +
            'update_time = excluded.update_time';
        const params = [
            rssEpisodeFailed.rssTaskId,
            rssEpisodeFailed.rssSubsId,
            rssEpisodeFailed.episode ?? null,
            rssEpisodeFailed.minioLink ?? null,
            rssEpisodeFailed.rootPath,
            rssEpisodeFailed.fileName,
            rssEpisodeFailed.status ?? EPISODE_FAILED_STATUS.PENDING,
            rssEpisodeFailed.reason ?? EPISODE_FAILED_REASON.UNKNOWN,
            rssEpisodeFailed.errorMessage ?? null,
            rssEpisodeFailed.retryCount ?? 0,
            rssEpisodeFailed.aiEpisode ?? null,
            rssEpisodeFailed.aiStatus ?? EPISODE_FAILED_AI_STATUS.PENDING,
            now,
            now
        ];
        return (transactionDB || __sqliteDB).insert(sql, params, null, dbName);
    },

    /**
     * 原子 CAS 抢占异常记录状态（用于 retryFailedEpisode 防止并发重入）
     * @param {number} id - 异常记录 ID
     * @param {string[]} fromStatuses - 允许的前置状态集合
     * @param {string} toStatus - 目标状态
     * @returns {Promise<ExecResult>} rows === 1 表示抢占成功
     */
    casUpdateFailedStatus: (id, fromStatuses, toStatus) => {
        const placeholders = fromStatuses.map(() => '?').join(',');
        const sql = `UPDATE rss_episode_failed SET status = ?, update_time = ? WHERE id = ? AND status IN (${placeholders})`;
        return __sqliteDB.update(sql, [toStatus, new Date(), id, ...fromStatuses], null, dbName);
    },

    /**
     * 标记异常记录已修复（保留原始 reason 以便审计，清空 error_message）
     * @param {number} id - 异常记录 ID
     * @param {{ episode?: string|null, minioLink?: string|null, fileName?: string|null }} [patch={}]
     * @returns {Promise<ExecResult>}
     */
    markFailedResolved: (id, patch = {}) => {
        const params = [EPISODE_FAILED_STATUS.RESOLVED, null, new Date()];
        let sql = 'UPDATE rss_episode_failed SET status = ?, error_message = ?, update_time = ? ';
        if (__isNotBlank(patch.episode)) {
            sql += ', episode = ? ';
            params.push(String(patch.episode));
        }
        if (__isNotBlank(patch.minioLink)) {
            sql += ', minio_link = ? ';
            params.push(patch.minioLink);
        }
        if (__isNotBlank(patch.fileName)) {
            sql += ', file_name = ? ';
            params.push(patch.fileName);
        }
        sql += 'WHERE id = ?';
        params.push(id);
        return __sqliteDB.update(sql, params, null, dbName);
    },

    /**
     * 重试失败后回退异常记录至 PENDING，累加 retry_count 并更新最新失败原因与错误详情
     * @param {number} id - 异常记录 ID
     * @param {{ reason: string, errorMessage?: string|null, episode?: string|null, minioLink?: string|null, fileName?: string|null }} payload
     * @returns {Promise<ExecResult>}
     */
    markFailedRetryFailed: (id, payload) => {
        const params = [
            EPISODE_FAILED_STATUS.PENDING,
            payload.reason ?? EPISODE_FAILED_REASON.UNKNOWN,
            payload.errorMessage ?? null,
            new Date()
        ];
        let sql = 'UPDATE rss_episode_failed SET status = ?, reason = ?, error_message = ?, retry_count = retry_count + 1, update_time = ? ';
        if (__isNotBlank(payload.episode)) {
            sql += ', episode = ? ';
            params.push(String(payload.episode));
        }
        if (__isNotBlank(payload.minioLink)) {
            sql += ', minio_link = ? ';
            params.push(payload.minioLink);
        }
        if (__isNotBlank(payload.fileName)) {
            sql += ', file_name = ? ';
            params.push(patchFileName(payload.fileName));
        }
        sql += 'WHERE id = ?';
        params.push(id);
        return __sqliteDB.update(sql, params, null, dbName);
    },

    /**
     * 忽略指定异常剧集（如 NCOP/PV/CM 等非正片，不再计入未处理异常数）
     * @param {number} id - 异常记录 ID
     * @returns {Promise<ExecResult>}
     */
    ignoreFailedEpisodeById: (id) => {
        const sql = 'UPDATE rss_episode_failed SET status = ?, update_time = ? WHERE id = ? AND status NOT IN (?, ?)';
        return __sqliteDB.update(sql, [
            EPISODE_FAILED_STATUS.IGNORED,
            new Date(),
            id,
            EPISODE_FAILED_STATUS.RESOLVED,
            EPISODE_FAILED_STATUS.RETRYING
        ], null, dbName);
    },

    /**
     * 更新异常剧集失败原因（兼容旧调用方）
     * @param {number} id - 异常记录 ID
     * @param {string} reason - 失败原因
     * @param {number|string} [episode] - 修正后的集数
     * @param {string|null} [errorMessage] - 错误信息
     * @returns {Promise<ExecResult>}
     */
    updateFailedReasonById: (id, reason, episode, errorMessage = null) => {
        const params = [reason, errorMessage, new Date()];
        let sql = 'UPDATE rss_episode_failed SET reason = ?, error_message = ?, update_time = ? ';
        if (__isNotBlank(episode)) {
            sql += ', episode = ? ';
            params.push(String(episode));
        }
        sql += 'WHERE id = ?';
        params.push(id);
        return __sqliteDB.update(sql, params, null, dbName);
    },

    /**
     * 更新异常剧集的存储链接与失败原因（兼容旧调用方）
     * @param {number} id - 异常记录 ID
     * @param {string} minioLink - 存储链接
     * @param {string} reason - 原因
     * @param {number|string} [episode] - 集数
     * @param {string|null} [errorMessage] - 错误信息
     * @returns {Promise<ExecResult>}
     */
    updateFailedMinioLinkAndReasonById: (id, minioLink, reason, episode, errorMessage = null) => {
        const params = [reason, minioLink, errorMessage, new Date()];
        let sql = 'UPDATE rss_episode_failed SET reason = ?, minio_link = ?, error_message = ?, update_time = ? ';
        if (__isNotBlank(episode)) {
            sql += ', episode = ? ';
            params.push(String(episode));
        }
        sql += 'WHERE id = ?';
        params.push(id);
        return __sqliteDB.update(sql, params, null, dbName);
    },

    /**
     * 修改异常剧集对应的本地文件名
     * @param {string} fileName - 新文件名
     * @param {number} id - 异常记录 ID
     * @returns {Promise<ExecResult>}
     */
    updateFailedEpisodeFileNameById: (fileName, id) => {
        const sql = 'UPDATE rss_episode_failed SET file_name = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [fileName, new Date(), id], null, dbName);
    },

    /**
     * 修正异常剧集的核心信息（将空字符串归一化为 null，避免下游 ??= 误判）
     * @param {Object} data - 修正数据
     * @param {number} data.id - 记录 ID
     * @param {number|string} [data.episode] - 修正集数
     * @param {string} [data.link] - 存储链接
     * @param {string} data.rootPath - 本地根路径
     * @param {string} data.fileName - 文件名
     * @returns {Promise<ExecResult>}
     */
    updateFailedEpisodeById: (data) => {
        const normalizedEpisode = __isNotBlank(data.episode) ? String(data.episode).trim() : null;
        const normalizedLink = __isNotBlank(data.link) ? String(data.link).trim() : null;
        const sql = 'UPDATE rss_episode_failed SET episode = ?, minio_link = ?, root_path = ?, file_name = ?, update_time = ? ' +
            'WHERE id = ? AND status NOT IN (?, ?)';
        return __sqliteDB.update(sql, [
            normalizedEpisode,
            normalizedLink,
            data.rootPath,
            data.fileName,
            new Date(),
            data.id,
            EPISODE_FAILED_STATUS.RESOLVED,
            EPISODE_FAILED_STATUS.RETRYING
        ], null, dbName);
    },

    /**
     * 统计指定种子任务下尚未解决（PENDING / RETRYING）的异常剧集数
     * @param {number} rssTaskId - 种子任务 ID
     * @returns {Promise<number>}
     */
    countUnresolvedFailedByTaskId: async (rssTaskId) => {
        const sql = 'SELECT COUNT(1) AS count FROM rss_episode_failed WHERE rss_task_id = ? AND status IN (?, ?)';
        return __sqliteDB.selectOne(sql, [rssTaskId, ...UNRESOLVED_FAILED_EPISODE_STATUS], null, dbName).then(data => data?.count || 0);
    },

    /**
     * 物理删除异常记录
     * @param {number} id - 异常记录 ID
     * @returns {Promise<ExecResult>}
     */
    deleteOneFailedById: id => {
        const sql = 'DELETE FROM rss_episode_failed WHERE id=?';
        return __sqliteDB.delete(sql, [id], null, dbName);
    },

    /**
     * 检查异常记录绑定的种子任务是否仍存在
     * @param {number} id - 异常记录 ID
     * @returns {Promise<boolean>}
     */
    selectFailedTaskExistsById: async id => {
        const sql = 'SELECT ref.id, COUNT(rt.id) count FROM rss_episode_failed ref INNER JOIN rss_torrent_task rt ON ref.rss_task_id=rt.id WHERE ref.id=? GROUP BY ref.id';
        return __sqliteDB.selectOne(sql, [id], null, dbName).then(data => (data?.count ?? 0) > 0);
    },

    /**
     * 查询未修复（PENDING / RETRYING）的异常剧集总数
     * @returns {Promise<number>}
     */
    selectFailedCount: async () => {
        const sql = 'SELECT COUNT(*) AS count FROM rss_episode_failed WHERE status IN (?, ?)';
        return __sqliteDB.selectOne(sql, [...UNRESOLVED_FAILED_EPISODE_STATUS], null, dbName).then(data => data?.count || 0);
    },

    /* ================= 阶段 3 预留：AI 异步兜底查询/回填 ================= */

    /**
     * 查询待执行本地小模型集数兜底的异常记录（状态为 PENDING、原因为 RESOLVE_FAILED 且 ai_status = 0）
     * @param {number} [limit=20] - 单批上限
     * @returns {Promise<QueryResult<any>>}
     */
    selectPendingAiFailedEpisodes: (limit = 20) => {
        const sql = 'SELECT id, rss_task_id, rss_subs_id, episode, root_path, file_name, status, reason, ai_episode, ai_status ' +
            'FROM rss_episode_failed ' +
            'WHERE status = ? AND reason = ? AND ai_status = ? ' +
            'ORDER BY id ASC LIMIT ?';
        return __sqliteDB.selectAll(sql, [
            EPISODE_FAILED_STATUS.PENDING,
            EPISODE_FAILED_REASON.RESOLVE_FAILED,
            EPISODE_FAILED_AI_STATUS.PENDING,
            limit
        ], null, dbName);
    },

    /**
     * 回填本地小模型的集数识别结果与状态（防止重复唤醒推理）
     * @param {number} id - 异常记录 ID
     * @param {string|null} aiEpisode - 模型识别出的建议集数
     * @param {number} aiStatus - AI 状态 (EPISODE_FAILED_AI_STATUS)
     * @returns {Promise<ExecResult>}
     */
    updateFailedAiResult: (id, aiEpisode, aiStatus) => {
        const sql = 'UPDATE rss_episode_failed SET ai_episode = ?, ai_status = ?, update_time = ? WHERE id = ?';
        return __sqliteDB.update(sql, [aiEpisode ?? null, aiStatus, new Date(), id], null, dbName);
    }
};

function patchFileName(fileName) {
    return String(fileName).trim();
}
