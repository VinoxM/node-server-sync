import { saveTrackers, multiExpandTorrentTracker, expandTorrentTracker, getTrackersMapping } from "#modules/anime/service/rss/rssTrackerService.js";
import { GetterContextSubscribe } from '#core/context/subscribe.js';
import rssResultRep from "#modules/anime/repository/rss/rssResultRep.js";
import rssTaskRep from "#modules/anime/repository/rss/rssTaskRep.js";
import { EPISODE_FAILED_AI_STATUS } from "#modules/anime/constants/rssTaskStatusConst.js";
import { detectEpisodePadWidth, extractRssResultEpisodeWithQwen } from "#modules/agent/service/qwenAgentService.js";

const episodeMatches = new GetterContextSubscribe('episodeMatches', () => __env.get('rss.episodeMatches', []));

/**
 * 获取全局集数/话数正则匹配模板列表
 * @returns {string[]}
 */
export function getEpisodeMatches() {
    return episodeMatches.getValue() ?? [];
}

/**
 * 格式化并持久化一条 RSS 抓取条目
 * @param {Object} result - 抓取条目数据
 * @returns {Promise<void>}
 */
export async function addOneResult(result) {
    const trackers = expandTorrentTracker(result);
    const trackerArr = await saveTrackers(trackers);
    handleRssResultProperties(result, { trackerArr });
    const { rows } = await rssResultRep.insertOne(result);
    rows || __throwMessage('Add rss result failed. Cause: exists.');
}

/**
 * 批量格式化并持久化 RSS 抓取条目列表
 * @param {Array<any>} resultArr - 抓取条目列表
 * @returns {Promise<number>} 成功插入的条数
 */
export async function addManyResult(resultArr) {
    if (__isEmptyArray(resultArr)) return 0;
    const trackers = multiExpandTorrentTracker(resultArr);
    const trackerArr = await saveTrackers(trackers);
    resultArr.forEach(result => handleRssResultProperties(result, { trackerArr }));
    const { rows } = await rssResultRep.insertMany(resultArr);
    return rows;
}

/**
 * 根据订阅 ID 查询所有抓取条目（拼接完整 Magnet 链接，并关联已有下载任务状态）
 * @param {number|string} subsId - 订阅 ID
 * @returns {Promise<Array<any>>}
 */
export async function getResultsBySubsId(subsId) {
    const [trackers, { data }, taskRes] = await Promise.all([
        getTrackersMapping(),
        rssResultRep.selectRssResultsByPid(subsId),
        rssTaskRep.selectBySubsId(subsId)
    ]);
    const taskByResultId = new Map();
    for (const task of taskRes?.data || []) {
        if (task?.rssResultId !== undefined && task?.rssResultId !== null) {
            taskByResultId.set(task.rssResultId, task);
        }
    }
    return data.map(item => {
        const torrent = [item.torrent, (item.tracker ?? '').split(',').map(t => t in trackers ? trackers[t] : '').join('&tr=')].join('&tr=');
        const { tracker, ...result } = item;
        result.torrent = 'magnet:?xt=urn:btih:' + torrent;
        const task = taskByResultId.get(item.id);
        if (task) {
            result.taskId = task.id;
            result.taskStatus = task.status;
        }
        return result;
    });
}

/**
 * 删除单条 RSS 抓取结果
 * @param {number|string} id - 抓取结果主键 ID
 * @returns {Promise<void>}
 */
export async function deleteOneResult(id) {
    const { rows } = await rssResultRep.deleteOneById(id);
    rows || __throwMessage('Delete rss result failed. Cause: not exists.');
}

/**
 * 删除指定订阅下的所有抓取结果
 * @param {number|string} subsId - 订阅 ID
 * @returns {Promise<{ rows: number }>}
 */
export async function deleteAllSubscribeResults(subsId) {
    return rssResultRep.deleteByPid(subsId);
}

/**
 * 伪删除/恢复（隐藏）单条 RSS 抓取结果
 * @param {number|string} id - 抓取结果 ID
 * @param {number} hide - 隐藏状态 (0: 否, 1: 是)
 * @returns {Promise<void>}
 */
export async function hideOneResult(id, hide) {
    const { rows } = await rssResultRep.fakeDeleteOneById(id, hide);
    rows || __throwMessage('Hide rss result failed. Cause: not exists.');
}

/**
 * 修改单条 RSS 抓取条目信息
 * @param {Object} result - 抓取条目数据
 * @returns {Promise<void>}
 */
export async function editOneResult(result) {
    const trackers = expandTorrentTracker(result);
    const trackerArr = await saveTrackers(trackers);
    handleRssResultProperties(result, { trackerArr });
    const { rows } = await rssResultRep.updateOne(result);
    rows || __throwMessage('Edit rss result failed.');
}

/**
 * 格式化 RSS 抓取结果条目的属性（生成自增 ID、关联 Tracker ID、提取集数及排序序号）
 * @param {Object} rssResult - 抓取条目
 * @param {Object} options - 选项
 * @param {Array<{ id: number, host: string }>} [options.trackerArr=null] - Tracker 列表
 */
function handleRssResultProperties(rssResult, { trackerArr = null }) {
    if (trackerArr !== null) {
        handleRssResultTrackers(rssResult, trackerArr);
    }
    handleRssResultEpisode(rssResult);
    handleRssResultSort(rssResult);
}

/**
 * 将 Tracker Host 匹配转换为逗号分隔的 Tracker ID 字符串
 * @param {Object} rssResult
 * @param {Array<{ id: number, host: string }>} trackerArr
 */
function handleRssResultTrackers(rssResult, trackerArr) {
    const trs = rssResult.trackers;
    if (trs) {
        rssResult.tracker = trackerArr.filter(tr => trs.indexOf(tr.host) > -1).map(tr => tr.id).join(',');
    }
}

/**
 * 解析并回填标题中的集数
 * @param {Object} rssResult
 */
function handleRssResultEpisode(rssResult) {
    if (!rssResult.hasOwnProperty('episode') || rssResult.episode.trim() === '') {
        rssResult.episode = "-";
        const title = rssResult.title;
        getEpisodeMatches().some(match => {
            const exec = new RegExp(match, 'i').exec(title);
            if (exec !== null) {
                rssResult.episode = exec[1];
                return true;
            }
            return false;
        });
    }
}

/**
 * 计算用于列表排序的序号
 * @param {Object} rssResult
 */
function handleRssResultSort(rssResult) {
    if (!rssResult.hasOwnProperty('sort')) {
        rssResult.sort = 0;
        if (rssResult.hasOwnProperty('episode')) {
            const episode = rssResult.episode + '';
            let sort = episode.split('-')[0];
            if (Number(sort) > 0) {
                rssResult.sort = Number(sort);
            }
        }
    }
}

/* ================= 阶段 3：本地小模型 (Qwen2.5-3B) 集数回填 ================= */

/**
 * 异步批量回填 rss_result 中正则未命中 (episode = '-') 的记录集数
 * 严格串行（并发 1）调用本地 Qwen2.5-3B，充分复用前缀 KV Cache 并避免抢占在线槽位
 * @param {AbortSignal} [signal] - 定时任务协同取消信号
 * @param {{ batchSize?: number, timeout?: number, allowRange?: boolean }} [options={}] - 批次与超时配置
 * @returns {Promise<{ processed: number, resolved: number, unresolvable: number, skipped: number, resolvedPids: number[] }>}
 */
export async function backfillUnresolvedResultEpisodesWithAi(signal, options = {}) {
    const cfg = __env.get('rss.episodeBackfill', {});
    const batchSize = Number(options.batchSize ?? cfg.batchSize) || 20;
    const timeout = Number(options.timeout ?? cfg.timeout) || 30000;
    const allowRange = options.allowRange ?? cfg.allowRange ?? true;

    const { data: rows } = await rssResultRep.selectPendingAiUnresolved(batchSize);
    if (!rows || rows.length === 0) {
        return { processed: 0, resolved: 0, unresolvable: 0, skipped: 0, resolvedPids: [] };
    }

    let processed = 0;
    let resolved = 0;
    let unresolvable = 0;
    let skipped = 0;
    const resolvedPidSet = new Set();
    const padWidthCache = new Map();

    for (const row of rows) {
        if (signal?.aborted) {
            __log.warn('[RssResult][AI] Backfill aborted by signal.');
            break;
        }
        processed++;

        try {
            let padWidth = padWidthCache.get(row.pid);
            if (padWidth === undefined) {
                const { data: recentRows } = await rssResultRep.selectRecentEpisodesByPid(row.pid, 10);
                padWidth = detectEpisodePadWidth((recentRows || []).map(r => r.episode));
                padWidthCache.set(row.pid, padWidth);
            }

            const aiResult = await extractRssResultEpisodeWithQwen(row.title, {
                allowRange,
                padWidth,
                timeout,
                signal
            });

            if (aiResult.valid && aiResult.episode && aiResult.episode !== '-') {
                const sort = Number(String(aiResult.episode).split('-')[0]) || 0;
                await rssResultRep.updateAiEpisodeResult(row.id, {
                    episode: aiResult.episode,
                    sort,
                    aiStatus: EPISODE_FAILED_AI_STATUS.RESOLVED
                });
                resolved++;
                resolvedPidSet.add(row.pid);
                __log.info(`[RssResult][AI] Backfilled result[${row.id}] episode=${aiResult.episode} (type=${aiResult.type}) | ${row.title}`);
            } else {
                await rssResultRep.updateAiEpisodeResult(row.id, {
                    aiStatus: EPISODE_FAILED_AI_STATUS.UNRESOLVABLE
                });
                unresolvable++;
                __log.debug(`[RssResult][AI] Marked result[${row.id}] as unresolvable (type=${aiResult.type}) | ${row.title}`);
            }
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') {
                __log.warn('[RssResult][AI] Backfill interrupted during model request.');
                break;
            }
            // 超时或服务不可达时不标记 UNRESOLVABLE，留待下轮重试
            skipped++;
            __log.warn(`[RssResult][AI] Backfill result[${row.id}] skipped due to error:`, err?.message ?? err);
        }
    }

    const resolvedPids = Array.from(resolvedPidSet);
    __log.info(`[RssResult][AI] Backfill complete. Processed: ${processed}, Resolved: ${resolved}, Unresolvable: ${unresolvable}, Skipped: ${skipped}.`);
    return { processed, resolved, unresolvable, skipped, resolvedPids };
}