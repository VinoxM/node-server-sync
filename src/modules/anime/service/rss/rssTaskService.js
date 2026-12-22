import path, { join } from 'path';
import {
    addTorrent, torrentFiles, torrentInfo, deleteTorrent,
    torrentsInfo, generateTorrentState, stopTorrent, startTorrent,
    extractInfoHash, isQbitTimeoutError
} from "#modules/download/qbitorrentService.js";
import {
    TASK_STATUS,
    FAILED_TASK_STATUS,
    EPISODE_FAILED_STATUS,
    EPISODE_FAILED_REASON
} from "#modules/anime/constants/rssTaskStatusConst.js";
import rssEpisodeRep from "#modules/anime/repository/rss/rssEpisodeRep.js";
import rssResultRep from "#modules/anime/repository/rss/rssResultRep.js";
import rssTaskRep from "#modules/anime/repository/rss/rssTaskRep.js";
import {
    EpisodeProcessError,
    isFileExtAnime,
    processSingleEpisodeFile,
    runInEpisodeResolveQueue
} from "#modules/anime/service/rss/rssEpisodeService.js";
import { filterUserRssFavorites } from "#modules/anime/service/rssFavoritesService.js";
import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import { sanitizeAlertSummary } from '#modules/notification/utils/notificationUtil.js';
import { resolveEpisodeSubtitle } from '#modules/anime/service/rss/rssSubtitleService.js';
import rssSubscribeRep from '#modules/anime/repository/rss/rssSubscribeRep.js';
import { concatTracker } from '#modules/anime/service/rss/rssTrackerService.js';

const TORRENT_STOPPED_STATE = ['stoppedDL', 'stoppedUP', 'stalledUP'];
const canDeleteStatus = [TASK_STATUS.FAILED, TASK_STATUS.DOWNLOADING, TASK_STATUS.RESOLVE_FAILED, TASK_STATUS.COMPLETE, TASK_STATUS.PARTIALLY_COMPLETE];
const canCompleteStatus = [TASK_STATUS.PARTIALLY_COMPLETE, TASK_STATUS.RESOLVE_FAILED];
const canRetryStatus = [...FAILED_TASK_STATUS];

/** 当前正在内存队列中解析的任务 ID 集合（防止定时巡检误判活跃长任务为僵尸超时） */
const activeResolvingTaskIds = new Set();

/** 当前正在执行重试的任务 ID 集合（防止并发重复触发 qBittorrent 写入/解析） */
const retryingTaskIds = new Set();

/**
 * 统一提取异常文案，优先兼容 `__throwMessage` 抛出的 `{ msg, code, status }` 业务对象，避免入库 `[object Object]`
 * @param {any} err
 * @returns {string}
 */
function extractErrorMessage(err) {
    if (err === undefined || err === null) return 'Unknown error.';
    if (typeof err === 'string') return err.trim() || 'Unknown error.';
    if (typeof err === 'object') {
        if (typeof err.msg === 'string' && err.msg.trim()) {
            return err.msg.trim();
        }
        if (typeof err.message === 'string' && err.message.trim()) {
            return err.message.trim();
        }
        try {
            return JSON.stringify(err);
        } catch {
            return String(err);
        }
    }
    return String(err);
}

/**
 * 将重试阶段异常转换为面向前端的安全业务提示（禁止透传原始运行时 Error.message）
 * @param {any} err
 * @param {string} [fallback='Retry torrent task failed.']
 * @returns {string}
 */
function toSafeRetryErrorMessage(err, fallback = 'Retry torrent task failed.') {
    if (isQbitTimeoutError(err)) {
        return 'qBittorrent request timeout, please retry later.';
    }
    if (err && typeof err === 'object' && typeof err.msg === 'string' && err.msg.trim()) {
        return err.msg.trim();
    }
    return fallback;
}

/**
 * 推送任务添加成功通知
 * @param {{ taskId: number, resultId: number }} payload
 */
async function pushTaskAddedNotification({ taskId, resultId }) {
    const rssResult = resultId ? await rssResultRep.selectResultTitleById(resultId).catch(() => null) : null;
    await pushNotification({
        event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
        title: '番剧种子任务已添加',
        message: rssResult?.title || '',
        extra: {
            action: 'added',
            level: NOTIFICATION_LEVEL.INFO,
            resultId,
            taskId,
            title: rssResult?.title
        }
    }, 'RssTaskService').catch(notiErr => {
        __log.warn(`[RssTask] Push task-added notification failed for task[${taskId}]:`, extractErrorMessage(notiErr));
    });
}

/**
 * 推送任务添加失败告警通知
 * @param {{ taskId: number, rssSubsId: number, resultId: number, title?: string, errorMessage: string, err?: any }} payload
 */
async function pushTaskAddFailedNotification({ taskId, rssSubsId, resultId, title, errorMessage, err }) {
    const rssResult = resultId ? await rssResultRep.selectResultTitleById(resultId).catch(() => null) : null;
    const displayTitle = rssResult?.title || title || '';
    const errorSummary = sanitizeAlertSummary(errorMessage, 160);
    await pushNotification({
        event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
        title: '番剧种子任务添加失败',
        message: `${displayTitle ? `${displayTitle}：` : ''}${errorSummary || '请检查 qBittorrent 状态'}`,
        extra: {
            action: 'add-failed',
            level: NOTIFICATION_LEVEL.ERROR,
            stage: 'add',
            errorCode: isQbitTimeoutError(err) ? 'QBIT_TIMEOUT' : 'QBIT_ADD_FAILED',
            taskId,
            rssSubsId,
            resultId,
            title: displayTitle || null,
            errorSummary
        }
    }, 'RssTaskService').catch(notiErr => {
        __log.warn(`[RssTask] Push add-failed notification failed for task[${taskId}]:`, extractErrorMessage(notiErr));
    });
}

/**
 * 确保种子已存在于 qBittorrent 中：
 * 1. 添加前按提取到的 InfoHash 先查询 qBittorrent，若已存在则直接接管，避免重复加种；
 * 2. 若 addTorrent 发生超时，补查一次 torrentInfo(hash)，服务端实际已入队时自动恢复接管。
 * @param {string} torrent - 磁力链接或种子链接
 * @param {string} logLabel - 日志标识
 * @returns {Promise<{ hash: string|null, info: any|null, alreadyExists: boolean, recoveredFromTimeout: boolean }>}
 */
async function ensureTorrentInQbit(torrent, logLabel) {
    const extractedHash = extractInfoHash(torrent);
    if (extractedHash) {
        try {
            const existingInfo = await torrentInfo(extractedHash);
            if (existingInfo) {
                const normalizedHash = existingInfo.hash ? String(existingInfo.hash).toLowerCase() : extractedHash;
                __log.info(`[RssTask] Found existing torrent in qBittorrent for ${logLabel}, skipping add. Hash: ${normalizedHash}, Progress: ${existingInfo.progress}`);
                return {
                    hash: normalizedHash,
                    info: existingInfo,
                    alreadyExists: true,
                    recoveredFromTimeout: false
                };
            }
        } catch (probeErr) {
            __log.warn(`[RssTask] Pre-check torrentInfo failed for ${logLabel}, proceeding to addTorrent:`, extractErrorMessage(probeErr));
        }
    }

    try {
        const res = await addTorrent(torrent);
        if (!res) {
            __throwMessage('Add torrent returned empty response.');
        }
        return {
            hash: res.hash ?? extractedHash ?? null,
            info: null,
            alreadyExists: false,
            recoveredFromTimeout: false
        };
    } catch (addErr) {
        if (extractedHash && isQbitTimeoutError(addErr)) {
            try {
                const recoveredInfo = await torrentInfo(extractedHash);
                if (recoveredInfo) {
                    const normalizedHash = recoveredInfo.hash ? String(recoveredInfo.hash).toLowerCase() : extractedHash;
                    __log.warn(`[RssTask] Add torrent timed out for ${logLabel}, but found existing torrent in qBittorrent. Recovering hash: ${normalizedHash}, Progress: ${recoveredInfo.progress}`);
                    return {
                        hash: normalizedHash,
                        info: recoveredInfo,
                        alreadyExists: true,
                        recoveredFromTimeout: true
                    };
                }
            } catch (recoverErr) {
                __log.warn(`[RssTask] Post-timeout torrentInfo check failed for ${logLabel}:`, extractErrorMessage(recoverErr));
            }
        }
        throw addErr;
    }
}

/**
 * 当接管到的 qBittorrent 种子已 100% 完成时，直接 CAS 抢占进入 RESOLVING 并投递解析队列
 * @param {{ id: number, rssSubsId: number, rssResultId: number, hash: string|null }} task
 * @param {any} info
 * @returns {Promise<boolean>} 是否成功抢占并入队解析
 */
async function tryEnqueueIfTorrentCompleted(task, info) {
    if (!info || info.progress !== 1) return false;
    const { rows } = await rssTaskRep.casUpdateStatusById(
        task.id,
        TASK_STATUS.DOWNLOADING,
        TASK_STATUS.RESOLVING,
        null
    );
    if (rows === 1) {
        __log.info(`[RssTask] Attached completed torrent for task[${task.id}], enqueuing async resolve immediately.`);
        enqueueResolveTask({
            id: task.id,
            rssSubsId: task.rssSubsId,
            rssResultId: task.rssResultId,
            hash: task.hash,
            uuid: null,
            status: TASK_STATUS.RESOLVING
        });
        return true;
    }
    return false;
}

/**
 * 根据用户收藏过滤并批量触发 RSS 下载任务
 * @param {Array<{ rssSubsId: number, [key: string]: any }>} rssSubsArr - 待检查的订阅关联列表
 */
export async function addRssTasksFromFavorites(rssSubsArr) {
    const arr = Array.from(rssSubsArr);
    if (arr.length === 0) return;
    await filterUserRssFavorites(arr.map(o => o.rssSubsId)).then(async data => {
        const favorites = Array.from(data).map(o => o.rssSubscribeId);
        const tasks = arr.filter(o => favorites.includes(o.rssSubsId));
        for (const rssTask of tasks) {
            await addRssTask(rssTask);
        }
    });
}

/**
 * 响应 Webhook 手动触发单个 RSS 结果的下载任务
 * @param {number|string} rssSubsId - 订阅 ID
 * @param {number|string} rssResultId - 抓取结果 ID
 * @returns {Promise<{ id: number, status: string }>}
 */
export async function addRssTaskFromWebhook(rssSubsId, rssResultId) {
    const rssResult = await rssResultRep.selectOneForTaskByIdAndPid(rssResultId, rssSubsId);
    const rssSubs = await rssSubscribeRep.selectOneById(rssSubsId);
    if (!rssResult || !rssSubs) {
        __throwMessage('Invalid rss result.');
    }
    const torrent = await concatTracker(rssResult.torrent, rssResult.tracker);
    const taskInfo = await addRssTask({
        torrent,
        title: rssSubs.name,
        rssSubsId: rssResult.pid,
        resultId: rssResult.id
    });
    return taskInfo ?? __throwMessage('Add task failed.');
}

/**
 * 添加一条 RSS 种子下载任务到 qBittorrent 并落库记录（基于 InfoHash 关联 + 固定业务 Tag）
 * @param {Object} rssTask - 任务载荷
 * @param {string} rssTask.torrent - 种子磁力链或文件链接
 * @param {string} rssTask.title - 资源标题
 * @param {number} rssTask.rssSubsId - 订阅 ID
 * @param {number} rssTask.resultId - 抓取结果 ID
 * @returns {Promise<{ id: number, status: string, hash?: string|null }|null>}
 */
export async function addRssTask(rssTask) {
    const { torrent, title, rssSubsId, resultId } = rssTask;
    const existing = await rssTaskRep.selectByResultId(resultId);
    if (existing && existing.status !== TASK_STATUS.FAILED) {
        __log.error(`[RssTask] Add torrent task failed: [${rssSubsId}:${resultId}], Cause exists (status=${existing.status}).`);
        return null;
    }
    const isRetryExisting = Boolean(existing && existing.status === TASK_STATUS.FAILED);
    if (isRetryExisting) {
        if (retryingTaskIds.has(existing.id)) {
            __log.warn(`[RssTask] Skip duplicate retry for task[${existing.id}] [${rssSubsId}:${resultId}], already retrying.`);
            return null;
        }
        retryingTaskIds.add(existing.id);
    }

    const logLabel = `[${rssSubsId}:${resultId}] ${title}`;
    __log.info(`[RssTask] ${isRetryExisting ? 'Retry failed' : 'Add'} torrent task: ${logLabel}`);

    let taskId = isRetryExisting ? existing.id : -1;
    let taskStatus = TASK_STATUS.FAILED;
    let finalHash = null;
    let ensured = null;
    let caughtError = null;
    let errorMessage = null;

    try {
        ensured = await ensureTorrentInQbit(torrent, logLabel);
        finalHash = ensured.hash ?? null;
        taskStatus = TASK_STATUS.DOWNLOADING;
        __log.info(`[RssTask] Add torrent task(${logLabel}) success. Hash: ${finalHash ?? 'unknown'}, AlreadyExists: ${ensured.alreadyExists}`);
    } catch (e) {
        caughtError = e;
        errorMessage = extractErrorMessage(e);
        __log.error(`[RssTask] Add torrent task(${logLabel}) failed. Cause: ${errorMessage}`, e);
    } finally {
        try {
            if (isRetryExisting) {
                const { rows } = await rssTaskRep.updateTaskOnRetry(existing.id, {
                    hash: taskStatus === TASK_STATUS.DOWNLOADING ? finalHash : null,
                    uuid: null,
                    status: taskStatus,
                    errorMessage: taskStatus === TASK_STATUS.FAILED ? errorMessage : null,
                    expectedStatuses: [TASK_STATUS.FAILED]
                });
                if (rows === 0) {
                    const latest = await rssTaskRep.selectById(existing.id);
                    if (latest) {
                        taskStatus = latest.status;
                        finalHash = latest.hash ?? null;
                    }
                }
            } else {
                taskId = await saveTask({
                    ...rssTask,
                    hash: taskStatus === TASK_STATUS.DOWNLOADING ? finalHash : null,
                    uuid: null,
                    errorMessage: taskStatus === TASK_STATUS.FAILED ? errorMessage : null
                }, taskStatus);
            }
        } finally {
            if (isRetryExisting) {
                retryingTaskIds.delete(existing.id);
            }
        }
    }

    if (taskStatus === TASK_STATUS.DOWNLOADING) {
        const enqueued = await tryEnqueueIfTorrentCompleted(
            { id: taskId, rssSubsId, rssResultId: resultId, hash: finalHash },
            ensured?.info
        );
        if (enqueued) {
            taskStatus = TASK_STATUS.RESOLVING;
        } else if (!ensured?.alreadyExists) {
            await pushTaskAddedNotification({ taskId, resultId });
        }
    } else if (taskStatus === TASK_STATUS.FAILED) {
        await pushTaskAddFailedNotification({
            taskId,
            rssSubsId,
            resultId,
            title,
            errorMessage: errorMessage || 'Add torrent failed.',
            err: caughtError
        });
    }

    return { id: taskId, status: taskStatus, hash: finalHash };
}

/**
 * 任务级重试：覆盖 FAILED（重新加种或反查接管已有种子）与 RESOLVE_FAILED（重新拉取种子状态并入队解析）
 * @param {number|string} taskId - 任务主键 ID
 * @returns {Promise<{ id: number, status: string, hash: string|null, action: string }>}
 */
export async function retryTask(taskId) {
    const task = await rssTaskRep.selectById(taskId);
    if (!task) {
        __throwMessage('Task not found.');
    }
    if (!canRetryStatus.includes(task.status)) {
        __throwMessage('Cannot retry task.');
    }
    if (retryingTaskIds.has(task.id)) {
        __throwMessage('Task is already retrying.');
    }

    retryingTaskIds.add(task.id);
    try {
        if (task.status === TASK_STATUS.FAILED) {
            const rssResult = await rssResultRep.selectOneForTaskByIdAndPid(task.rssResultId, task.rssSubsId);
            if (!rssResult) {
                __throwMessage('Invalid rss result.');
            }
            const torrent = await concatTracker(rssResult.torrent, rssResult.tracker);
            const logLabel = `task[${task.id}] [${task.rssSubsId}:${task.rssResultId}]`;

            let ensured;
            try {
                ensured = await ensureTorrentInQbit(torrent, logLabel);
            } catch (e) {
                const errorMessage = extractErrorMessage(e);
                __log.error(`[RssTask] Retry failed task[${task.id}] failed. Cause: ${errorMessage}`, e);
                await rssTaskRep.updateTaskOnRetry(task.id, {
                    hash: null,
                    uuid: null,
                    status: TASK_STATUS.FAILED,
                    errorMessage,
                    expectedStatuses: [TASK_STATUS.FAILED]
                });
                await pushTaskAddFailedNotification({
                    taskId: task.id,
                    rssSubsId: task.rssSubsId,
                    resultId: task.rssResultId,
                    errorMessage,
                    err: e
                });
                __throwMessage(toSafeRetryErrorMessage(e, 'Retry torrent task failed.'));
            }

            const finalHash = ensured.hash ?? null;
            const { rows } = await rssTaskRep.updateTaskOnRetry(task.id, {
                hash: finalHash,
                uuid: null,
                status: TASK_STATUS.DOWNLOADING,
                errorMessage: null,
                expectedStatuses: [TASK_STATUS.FAILED]
            });
            if (rows === 0) {
                __throwMessage('Task status changed, please refresh.');
            }

            const enqueued = await tryEnqueueIfTorrentCompleted(
                { id: task.id, rssSubsId: task.rssSubsId, rssResultId: task.rssResultId, hash: finalHash },
                ensured.info
            );
            if (enqueued) {
                return {
                    id: task.id,
                    status: TASK_STATUS.RESOLVING,
                    hash: finalHash,
                    action: 'resolve-enqueued'
                };
            }

            if (!ensured.alreadyExists) {
                await pushTaskAddedNotification({ taskId: task.id, resultId: task.rssResultId });
            }
            return {
                id: task.id,
                status: TASK_STATUS.DOWNLOADING,
                hash: finalHash,
                action: ensured.alreadyExists ? 'attached' : 'added'
            };
        }

        // 分支 B：RESOLVE_FAILED -> 反查 qBittorrent 状态并重新入队解析或回退 DOWNLOADING
        let identifier = task.hash || task.uuid;
        if (!identifier && task.rssResultId && task.rssSubsId) {
            const rssResult = await rssResultRep.selectOneForTaskByIdAndPid(task.rssResultId, task.rssSubsId);
            if (rssResult?.torrent) {
                identifier = extractInfoHash(rssResult.torrent);
            }
        }
        if (!identifier) {
            __throwMessage('Invalid task hash.');
        }

        let info = null;
        try {
            info = await torrentInfo(identifier);
        } catch (e) {
            const errorMessage = extractErrorMessage(e);
            __log.error(`[RssTask] Retry resolve-failed task[${task.id}] query qBittorrent failed. Cause: ${errorMessage}`, e);
            await rssTaskRep.updateStatusById(task.id, TASK_STATUS.RESOLVE_FAILED, errorMessage).catch(() => { });
            __throwMessage(toSafeRetryErrorMessage(e, 'Query qBittorrent torrent info failed.'));
        }

        if (!info) {
            const notFoundMsg = 'Torrent info not found in qBittorrent.';
            await rssTaskRep.updateStatusById(task.id, TASK_STATUS.RESOLVE_FAILED, notFoundMsg).catch(() => { });
            __throwMessage(notFoundMsg);
        }

        const resolvedHash = (info.hash ? String(info.hash).toLowerCase() : null)
            || (task.hash ? String(task.hash).toLowerCase() : null)
            || (/^[0-9a-fA-F]{40}$/.test(String(identifier)) ? String(identifier).toLowerCase() : null);

        if (info.progress < 1) {
            const { rows } = await rssTaskRep.updateTaskOnRetry(task.id, {
                hash: resolvedHash,
                uuid: task.uuid ?? null,
                status: TASK_STATUS.DOWNLOADING,
                errorMessage: null,
                expectedStatuses: [TASK_STATUS.RESOLVE_FAILED]
            });
            if (rows === 0) {
                __throwMessage('Task status changed, please refresh.');
            }
            return {
                id: task.id,
                status: TASK_STATUS.DOWNLOADING,
                hash: resolvedHash,
                action: 'requeued-downloading'
            };
        }

        const { rows } = await rssTaskRep.updateTaskOnRetry(task.id, {
            hash: resolvedHash,
            uuid: task.uuid ?? null,
            status: TASK_STATUS.RESOLVING,
            errorMessage: null,
            expectedStatuses: [TASK_STATUS.RESOLVE_FAILED]
        });
        if (rows === 0) {
            __throwMessage('Task status changed, please refresh.');
        }

        __log.info(`[RssTask] Retrying resolve-failed task[${task.id}], enqueuing async resolve.`);
        enqueueResolveTask({
            ...task,
            hash: resolvedHash,
            status: TASK_STATUS.RESOLVING
        });
        return {
            id: task.id,
            status: TASK_STATUS.RESOLVING,
            hash: resolvedHash,
            action: 'resolve-enqueued'
        };
    } finally {
        retryingTaskIds.delete(task.id);
    }
}

/**
 * 轻量异步唤醒入口（供 qBittorrent 极简回调脚本调用）：
 * 仅做查库 + CAS 乐观锁抢占 + 投递内部串行队列，立刻返回，彻底消除同步 HTTP 超时
 * @param {string} hash - 种子 InfoHash（qBittorrent 回调参数 %I）
 * @returns {Promise<{ accepted: boolean, taskId?: number, hash?: string, reason?: string }>}
 */
export async function notifyTorrentComplete(hash) {
    const normalizedHash = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
    if (!normalizedHash) {
        __throwMessage('Invalid torrent hash.');
    }
    const rssTask = await rssTaskRep.selectByHash(normalizedHash);
    if (!rssTask) {
        __log.debug(`[RssTask] Ignore notifyComplete for unmanaged torrent hash: ${normalizedHash}`);
        return { accepted: false, reason: 'Unmanaged torrent hash.' };
    }
    const { rows } = await rssTaskRep.casUpdateStatusById(
        rssTask.id,
        TASK_STATUS.DOWNLOADING,
        TASK_STATUS.RESOLVING,
        null
    );
    if (rows === 0) {
        __log.debug(`[RssTask] Skip notifyComplete for task[${rssTask.id}], current status: ${rssTask.status}`);
        return { accepted: false, taskId: rssTask.id, hash: normalizedHash, reason: `Task status is ${rssTask.status}` };
    }
    __log.info(`[RssTask] Accepted notifyComplete for task[${rssTask.id}], enqueuing async resolve.`);
    enqueueResolveTask(rssTask);
    return { accepted: true, taskId: rssTask.id, hash: normalizedHash };
}

/**
 * 定时轮询巡检下载中的种子任务（主兜底引擎）：
 * 1. 批量查询所有 DOWNLOADING 任务的 qBittorrent 进度，progress === 1 时 CAS 抢占入队解析；
 * 2. 巡检长时间滞留在 RESOLVING 的僵尸任务并告警/标记失败。
 * @param {AbortSignal} [signal] - 定时任务协同取消信号
 * @returns {Promise<{ checked: number, triggered: number, staleDetected: number }>}
 */
export async function syncDownloadingTorrents(signal) {
    let checked = 0;
    let triggered = 0;
    let staleDetected = 0;

    // 1. 巡检所有 DOWNLOADING 任务
    const { data: downloadingTasks } = await rssTaskRep.selectByStatus(TASK_STATUS.DOWNLOADING);
    if (downloadingTasks.length > 0) {
        checked = downloadingTasks.length;
        const validHashes = downloadingTasks.map(t => t.hash).filter(Boolean);
        let infoList = [];
        if (validHashes.length > 0) {
            try {
                infoList = await torrentsInfo(validHashes);
            } catch (err) {
                __log.error('[RssTask] Poll qBittorrent torrentsInfo failed:', err?.message ?? err);
            }
        }
        const infoMap = new Map();
        for (const item of infoList) {
            if (item?.hash) {
                infoMap.set(String(item.hash).toLowerCase(), item);
            }
        }

        for (const task of downloadingTasks) {
            if (signal?.aborted) break;
            let info = task.hash ? infoMap.get(String(task.hash).toLowerCase()) : null;

            // 兼容过渡期：缺少 hash 但存在旧 uuid 的存量任务，通过 uuid 回填 hash
            if (!info && !task.hash && task.uuid) {
                try {
                    info = await torrentInfo(task.uuid);
                    if (info?.hash) {
                        const normalized = String(info.hash).toLowerCase();
                        await rssTaskRep.updateTaskHashById(task.id, normalized);
                        task.hash = normalized;
                    }
                } catch (err) {
                    __log.warn(`[RssTask] Legacy UUID hash backfill failed for task[${task.id}]:`, err?.message ?? err);
                }
            }

            if (info && info.progress === 1) {
                const { rows } = await rssTaskRep.casUpdateStatusById(
                    task.id,
                    TASK_STATUS.DOWNLOADING,
                    TASK_STATUS.RESOLVING,
                    null
                );
                if (rows === 1) {
                    triggered++;
                    __log.info(`[RssTask] Poll detected completed torrent for task[${task.id}], enqueuing async resolve.`);
                    enqueueResolveTask({ ...task, hash: task.hash || String(info.hash).toLowerCase() });
                }
            }
        }
    }

    // 2. 巡检长时间卡在 RESOLVING 且不在当前内存活跃队列中的僵尸任务
    if (!signal?.aborted) {
        const staleMinutes = Number(__env.get('rss.torrentSync.staleResolvingMinutes', 30)) || 30;
        const beforeTime = new Date(Date.now() - staleMinutes * 60 * 1000);
        const { data: staleTasks } = await rssTaskRep.selectStaleByStatus(TASK_STATUS.RESOLVING, beforeTime);
        for (const task of staleTasks) {
            if (activeResolvingTaskIds.has(task.id)) continue;
            staleDetected++;
            const msg = `Task stuck in RESOLVING over ${staleMinutes}m (possibly interrupted by restart).`;
            const { rows } = await rssTaskRep.casUpdateStatusById(
                task.id,
                TASK_STATUS.RESOLVING,
                TASK_STATUS.RESOLVE_FAILED,
                msg
            );
            if (rows === 1) {
                __log.warn(`[RssTask] Marked stale task[${task.id}] as RESOLVE_FAILED.`);
                pushNotification({
                    event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
                    title: '番剧解析超时告警',
                    message: `任务 [${task.id}] 超过 ${staleMinutes} 分钟仍处于解析状态，已标记失败待排查`,
                    extra: {
                        action: 'resolve-stale',
                        level: NOTIFICATION_LEVEL.WARN,
                        stage: 'resolve',
                        errorCode: 'RESOLVE_STALE',
                        taskId: task.id,
                        rssSubsId: task.rssSubsId,
                        hash: task.hash,
                        staleMinutes,
                        errorSummary: sanitizeAlertSummary(msg)
                    }
                }, 'RssTaskService');
            }
        }
    }

    return { checked, triggered, staleDetected };
}

/**
 * 异步投递任务至统一串行解析队列（用于 /notifyComplete 与定时轮询）
 * @param {Object} rssTask - 任务对象
 */
function enqueueResolveTask(rssTask) {
    activeResolvingTaskIds.add(rssTask.id);
    runResolveTaskWithGuard(rssTask).catch(err => {
        __log.error(`[RssTask] Async resolve task[${rssTask.id}] uncaught error:`, err?.message ?? err);
    });
}

/**
 * 在统一串行队列中执行任务解析，并负责异常兜底与活跃集合清理
 * @param {Object} rssTask - 任务对象
 * @returns {Promise<any>}
 */
function runResolveTaskWithGuard(rssTask) {
    activeResolvingTaskIds.add(rssTask.id);
    return runInEpisodeResolveQueue(async () => {
        try {
            return await resolveTaskEpisode(rssTask);
        } catch (error) {
            const errorSummary = sanitizeAlertSummary(error);
            await rssTaskRep.updateStatusById(
                rssTask.id,
                TASK_STATUS.RESOLVE_FAILED,
                extractErrorMessage(error)
            ).catch(() => { });
            pushNotification({
                event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
                title: '番剧解析异常告警',
                message: `任务 [${rssTask.id}] 剧集解析失败：${errorSummary || '请手动介入处理'}`,
                extra: {
                    action: 'resolve-failed',
                    level: NOTIFICATION_LEVEL.ERROR,
                    stage: 'resolve',
                    errorCode: 'RESOLVE_EXCEPTION',
                    taskId: rssTask.id,
                    rssSubsId: rssTask.rssSubsId,
                    rssResultId: rssTask.rssResultId,
                    hash: rssTask.hash,
                    uuid: rssTask.uuid,
                    errorSummary
                }
            }, 'RssTaskService');
            throw error;
        } finally {
            activeResolvingTaskIds.delete(rssTask.id);
        }
    });
}

/**
 * 核心逻辑：解析已下载完成的种子文件（逐文件隔离：解析集数 -> 抽字幕/字体 -> 转码 -> 上传 MinIO -> 收尾清种）
 * @param {Object} rssTask - 任务对象
 * @returns {Promise<{ success: number, failed: number, skipped: number, result: Array<any> }|undefined>}
 */
async function resolveTaskEpisode(rssTask) {
    const { id, rssSubsId } = rssTask;
    const rssSubs = await rssSubscribeRep.selectOneById(rssSubsId);
    if (!rssSubs) {
        __log.error(`[RssTask] Resolve task[${id}] failed. Cause rss subscribe[${rssSubsId}] not found.`);
        await rssTaskRep.updateStatusById(id, TASK_STATUS.RESOLVE_FAILED, 'Rss subscribe not found.');
        return;
    }

    let hash = rssTask.hash;
    const info = await torrentInfo(hash || rssTask.uuid);
    if (!info) {
        __log.error(`[RssTask] Resolve task[${id}] failed. Cause task info not found in qBittorrent.`);
        await rssTaskRep.updateStatusById(id, TASK_STATUS.RESOLVE_FAILED, 'Torrent info not found in qBittorrent.');
        return;
    }

    if (info.progress !== 1) {
        __log.warn(`[RssTask] Resolve task[${id}] deferred. Cause download progress=${info.progress} < 1.`);
        await rssTaskRep.updateStatusById(id, TASK_STATUS.DOWNLOADING, null);
        return;
    }

    if (!hash && info.hash) {
        hash = String(info.hash).toLowerCase();
        await rssTaskRep.updateTaskHashById(id, hash);
    }

    const rootPath = info['save_path'] || info['root_path'];
    const fileInfoList = await torrentFiles(hash);
    if (!fileInfoList || !Array.isArray(fileInfoList)) {
        __log.error(`[RssTask] Resolve task[${id}] failed. Cause torrent files not found.`);
        await rssTaskRep.updateStatusById(id, TASK_STATUS.RESOLVE_FAILED, 'Torrent files not found.');
        return;
    }

    const files = Array.from(fileInfoList);
    const resultArr = [];
    const failedDetails = [];
    let failedCount = 0;
    let skippedCount = 0;

    for (const fileInfo of files) {
        const fileName = fileInfo.name;
        const simpleFileName = path.basename(fileName);
        const priority = parseInt(fileInfo.priority);
        const progress = parseFloat(fileInfo.progress);

        if (priority === 0) {
            __log.warn(`[RssTask] Skip low priority file: ${fileName}`);
            skippedCount++;
            continue;
        }
        if (progress < 1) {
            __log.warn(`[RssTask] Skip incomplete file: ${fileName}`);
            skippedCount++;
            continue;
        }

        const ext = path.extname(simpleFileName);
        if (!isFileExtAnime(ext)) {
            try {
                await resolveEpisodeSubtitle(id, rssSubsId, fileName, rootPath, rssSubs.season, rssSubs.name, simpleFileName);
            } catch (subErr) {
                __log.warn(`[RssTask] Resolve standalone subtitle[${fileName}] failed:`, subErr?.message ?? subErr);
            }
            skippedCount++;
            continue;
        }

        // 单文件级 try/catch 隔离：任意文件失败只落库 rss_episode_failed，不打断同包其余集数
        try {
            const processed = await processSingleEpisodeFile({
                rssTaskId: id,
                rssSubsId,
                rssSubs,
                rootPath,
                fileName
            });
            resultArr.push({
                id: processed.episodeId,
                episode: processed.episode,
                file: processed.filePath,
                link: processed.minioLink
            });
        } catch (err) {
            failedCount++;
            const reason = err instanceof EpisodeProcessError ? err.reason : EPISODE_FAILED_REASON.UNKNOWN;
            const errorMessage = extractErrorMessage(err);
            const failedFileName = (err instanceof EpisodeProcessError && err.fileName) ? err.fileName : fileName;
            if (failedDetails.length < 5) {
                failedDetails.push({
                    fileName: path.basename(failedFileName),
                    reason,
                    errorSummary: sanitizeAlertSummary(errorMessage, 160)
                });
            }
            __log.error(`[RssTask] Task[${id}] file[${failedFileName}] failed (reason=${reason}): ${errorMessage}`);
            await rssEpisodeRep.insertOneFailed({
                rssTaskId: id,
                rssSubsId,
                episode: err instanceof EpisodeProcessError ? err.episode : null,
                minioLink: err instanceof EpisodeProcessError ? err.minioLink : null,
                rootPath,
                fileName: failedFileName,
                status: EPISODE_FAILED_STATUS.PENDING,
                reason,
                errorMessage
            }).catch(dbErr => {
                __log.error(`[RssTask] Save episodeFailed record error for task[${id}] file[${failedFileName}]:`, dbErr);
            });
        }
    }

    const successCount = resultArr.length;
    __log.info(`[RssTask] Resolve task[${id}] finished. Success: ${successCount}, Failed: ${failedCount}, Skipped: ${skippedCount}.`);

    // 依据单文件汇总结果精确推进任务终态
    if (failedCount === 0) {
        await rssTaskRep.updateStatusById(id, TASK_STATUS.COMPLETE, null);
        await taskCompleted({ ...rssTask, hash });
    } else if (successCount > 0) {
        await rssTaskRep.updateStatusById(id, TASK_STATUS.PARTIALLY_COMPLETE, `${failedCount} episode(s) failed.`);
        const firstReason = failedDetails[0]?.errorSummary || failedDetails[0]?.reason || '';
        pushNotification({
            event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
            title: '番剧部分集数解析失败',
            message: `任务 [${id}]${rssSubs?.name ? ` (${rssSubs.name})` : ''} 成功 ${successCount} 集，失败 ${failedCount} 集${firstReason ? `：${firstReason}` : ''}`,
            extra: {
                action: 'partially-complete',
                level: NOTIFICATION_LEVEL.WARN,
                stage: 'resolve',
                errorCode: 'EPISODE_PARTIALLY_FAILED',
                taskId: id,
                rssSubsId,
                animeName: rssSubs?.name || null,
                hash,
                successCount,
                failedCount,
                errorSummary: firstReason,
                failedDetails
            }
        }, 'RssTaskService');
    } else {
        await rssTaskRep.updateStatusById(id, TASK_STATUS.RESOLVE_FAILED, `All ${failedCount} episode(s) failed.`);
        const firstReason = failedDetails[0]?.errorSummary || failedDetails[0]?.reason || '';
        pushNotification({
            event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
            title: '番剧解析失败告警',
            message: `任务 [${id}]${rssSubs?.name ? ` (${rssSubs.name})` : ''} 共 ${failedCount} 个视频解析失败${firstReason ? `：${firstReason}` : ''}`,
            extra: {
                action: 'resolve-failed',
                level: NOTIFICATION_LEVEL.ERROR,
                stage: 'resolve',
                errorCode: 'EPISODE_ALL_FAILED',
                taskId: id,
                rssSubsId,
                animeName: rssSubs?.name || null,
                hash,
                failedCount,
                errorSummary: firstReason,
                failedDetails
            }
        }, 'RssTaskService');
    }

    return {
        success: successCount,
        failed: failedCount,
        skipped: skippedCount,
        result: resultArr
    };
}

/**
 * 任务完成后清理 qBittorrent 种子并推送通知
 * @param {Object} rssTask
 */
async function taskCompleted(rssTask) {
    let hash = rssTask.hash;
    const info = await torrentInfo(hash || rssTask.uuid).catch(() => null);
    if (info) {
        if (info.progress !== 1) {
            __log.warn(`[RssTask] Complete task[${rssTask.id}] skipped torrent delete: progress=${info.progress}`);
        } else {
            hash ??= info.hash;
            await deleteTorrent(hash);
        }
    } else {
        __log.warn(`[RssTask] Complete task[${rssTask.id}] torrent info not found in qBittorrent, skipping deleteTorrent.`);
    }

    const rssResultId = rssTask.rssResultId;
    const rssResult = rssResultId ? await rssResultRep.selectResultTitleById(rssResultId) : null;
    pushNotification({
        event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
        title: '番剧种子下载完成',
        message: rssResult?.title || '',
        extra: {
            action: 'completed',
            level: NOTIFICATION_LEVEL.SUCCESS,
            rssResultId,
            taskId: rssTask.id,
            hash,
            title: rssResult?.title
        }
    }, 'RssTaskService');
}

/**
 * 持久化保存下载任务记录
 * @param {Object} rssTask - 任务数据
 * @param {string} [status=TASK_STATUS.FAILED] - 初始状态
 * @returns {Promise<number>} 任务主键 ID
 */
function saveTask(rssTask, status = TASK_STATUS.FAILED) {
    __log.debug(`[RssTask] Save one task, status: ${status}.`);
    return rssTaskRep.insertOne({ ...rssTask, status }).then(res => res.lastId);
}

/**
 * 批量查询种子任务在 qBittorrent 中的下载进度与实时状态
 * @param {number[]} taskIds - 任务 ID 列表
 * @returns {Promise<Array<{ id: number, percent?: string, state?: string }>>}
 */
export async function queryTaskTorrentInfo(taskIds) {
    const tasks = await rssTaskRep.selectByIds(taskIds);
    const toQuery = [];
    const excludes = tasks.filter(t => {
        if (t.hash) {
            toQuery.push(t);
            return false;
        }
        return true;
    });
    if (excludes.length > 0) {
        setupTasksHashByUUID(excludes);
    }
    const info = await torrentsInfo(toQuery.map(t => t.hash));
    const arr = Array.from(info || []);
    return toQuery.map(t => {
        const result = { id: t.id, status: t.status };
        const targetHash = String(t.hash).toLowerCase();
        const obj = arr.find(o => String(o.hash).toLowerCase() === targetHash);
        if (obj) {
            result.percent = (obj.progress * 100).toFixed(1) + '%';
            result.state = generateTorrentState(obj);
        }
        return result;
    });
}

/**
 * 过渡期兼容：针对历史上缺少 hash 的旧任务根据 UUID 异步查询并回填 hash
 * @param {Array<any>} tasks
 */
async function setupTasksHashByUUID(tasks) {
    const arr = Array.from(tasks);
    if (arr.length === 0) return;
    for (const task of arr) {
        if (!task.uuid) continue;
        try {
            const { id, uuid } = task;
            const info = await torrentInfo(uuid);
            if (info && info.hash) {
                await rssTaskRep.updateTaskHashById(id, String(info.hash).toLowerCase());
            }
        } catch (error) {
            __log.error(`[RssTask] Setup task[${task.id}] hash failed.`, error);
        }
    }
}

/**
 * 删除指定的种子任务（清理 qBittorrent 任务并删除记录）
 * @param {number} taskId - 任务 ID
 * @returns {Promise<ExecResult>}
 */
export async function deleteTask(taskId) {
    const task = await rssTaskRep.selectOneStatusById(taskId);
    if (!canDeleteStatus.includes(task?.status)) {
        __throwMessage('Cannot delete task.');
    }
    if (task.status !== TASK_STATUS.FAILED) {
        await removeCompleteTask(task);
    }
    return rssTaskRep.deleteOneById(taskId);
}

/**
 * 批量删除指定的种子任务
 * @param {Array<number>} taskIds - 任务 ID 集合
 * @returns {Promise<{rows: number}>}
 */
export async function deleteTaskBatch(taskIds) {
    if (__isEmptyArray(taskIds)) return { rows: 0 };
    let result = 0;
    for (const taskId of taskIds) {
        try {
            const { rows } = await deleteTask(taskId);
            result += rows;
        } catch (ignored) {
        }
    }
    return { rows: result };
}

/**
 * 暂停指定的下载任务
 * @param {number} taskId - 任务 ID
 * @returns {Promise<void>}
 */
export async function pauseTask(taskId) {
    const tasks = await rssTaskRep.selectByIds([taskId]);
    if (tasks.length === 0) {
        __throwMessage('Task not found.');
    }
    const task = tasks[0];
    if (!task.hash) {
        __throwMessage('Invalid task hash.');
    }
    await stopTorrent([task.hash]);
}

/**
 * 恢复指定的下载任务
 * @param {number} taskId - 任务 ID
 * @returns {Promise<void>}
 */
export async function resumeTask(taskId) {
    const tasks = await rssTaskRep.selectByIds([taskId]);
    if (tasks.length === 0) {
        __throwMessage('Task not found.');
    }
    const task = tasks[0];
    if (!task.hash) {
        __throwMessage('Invalid task hash.');
    }
    await startTorrent([task.hash]);
}

/**
 * 手动将部分完成/失败的任务标记为全部完成并清理种子
 * @param {number} taskId - 任务 ID
 * @returns {Promise<ExecResult>}
 */
export async function completeTask(taskId) {
    const task = await rssTaskRep.selectOneStatusById(taskId);
    if (!canCompleteStatus.includes(task?.status)) {
        __throwMessage('Cannot complete task.');
    }
    await removeCompleteTask(task);
    return rssTaskRep.updateStatusById(taskId, TASK_STATUS.COMPLETE, null);
}

/**
 * 校验任务状态并在停止状态下移除 qBittorrent 种子
 * @param {Object} task
 */
async function removeCompleteTask(task) {
    const identifier = task.hash || task.uuid;
    if (!identifier) return;
    const info = await torrentInfo(identifier);
    if (!info) {
        __log.warn(`[RssTask] Task torrent info[${task.id}] not found.`);
    } else if (!TORRENT_STOPPED_STATE.includes(info.state)) {
        __log.error(`[RssTask] Cannot delete torrent task[${task.id}]. Cause torrent state[${info.state}] not stopped.`);
        __throwMessage('Task state not stopped.');
    } else {
        const hash = task.hash || info.hash;
        await deleteTorrent(hash, true);
    }
}
