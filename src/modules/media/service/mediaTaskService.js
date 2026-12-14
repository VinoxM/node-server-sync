import aria2Service from "#modules/download/aria2Service.js";
import { getAria2Socket } from "#core/instance/aria2Socket.js";
import { Tracer } from "#core/infra/tracer.js";
import { MEDIA_ARIA2_TASK_STATUS, MEDIA_MINIO_STATUS } from "../constants/mediaConst.js";
import aria2TaskRep from "../repository/aria2TaskRep.js";
import videoMinioRep from "../repository/videoMinioRep.js";
import { removeRemoteFiles } from "#modules/ssh/sshExecutorService.js";
import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from "#modules/notification/constants/notificationConst.js";
import { sanitizeAlertSummary } from "#modules/notification/utils/notificationUtil.js";
import {
    addTask,
    pauseOrResumeTask,
    getTaskInfoAndDownloadStatus,
    getGidStatusMap,
    removeTask as removeAria2Task
} from "./minio/mediaAria2TaskService.js";
import { moveLocalFileToMinio, tryBackfillObjectSize } from "./minio/mediaMinioIoService.js";
import {
    transitionMinioStatus,
    cancelMinioRetry,
    updateVideoStatusByVideoMinioStatus,
    MINIO_STATUS_SOURCE
} from "./minio/mediaMinioStateService.js";

// 兼容再导出：aria2 任务原子操作已下沉至 mediaAria2TaskService，保持对外导入路径不变
export { addTask, pauseOrResumeTask, getTaskInfoAndDownloadStatus };

/* ============================ 可配置并发上传队列 ============================ */

const DEFAULT_UPLOAD_CONCURRENCY = 3;
const DEFAULT_STALE_UPLOADING_MINUTES = 60;
const DEFAULT_STALE_PREPARED_MINUTES = 10;
const START_FILE_PATH_BACKFILL_DELAY_MS = 2000;

/** @type {Set<number>} 正在上传或排队等待上传的 video_minio ID 集合（防重复入队 & 保护僵尸检测不误判活跃大文件） */
const activeUploadingMinioIds = new Set();

/** @type {Array<{ minioId: number, run: () => Promise<void>, store: any }>} 等待执行的上传任务队列 */
const uploadQueue = [];

/** @type {number} 当前正在并发执行中的上传任务数 */
let runningUploadCount = 0;

/** @type {Map<string, NodeJS.Timeout>} 等待延迟回填 file_path 的定时器集合 (gid -> timer) */
const pendingFilePathTimers = new Map();

/** @type {boolean} Aria2 WebSocket 事件监听是否已注册 */
let aria2ListenersRegistered = false;

/**
 * 读取当前配置的上传并发上限（支持配置热更新）
 * @returns {number}
 */
function getUploadConcurrencyLimit() {
    const raw = Number(__env.get('media.aria2Upload.concurrency', DEFAULT_UPLOAD_CONCURRENCY));
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_UPLOAD_CONCURRENCY;
}

/**
 * 读取滞留 UPLOADING 僵尸检测阈值（分钟，支持配置热更新）
 * @returns {number}
 */
function getStaleUploadingMinutes() {
    const raw = Number(__env.get('media.aria2Sync.staleUploadingMinutes', DEFAULT_STALE_UPLOADING_MINUTES));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALE_UPLOADING_MINUTES;
}

/**
 * 读取滞留 PREPARED 僵尸检测阈值（分钟，支持配置热更新）
 * @returns {number}
 */
function getStalePreparedMinutes() {
    const raw = Number(__env.get('media.aria2Sync.stalePreparedMinutes', DEFAULT_STALE_PREPARED_MINUTES));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALE_PREPARED_MINUTES;
}

/**
 * 判断 URI 是否为本地 file: 协议（file: 协议拷贝不设超时，不纳入 Aria2 滞留上传恢复）
 * @param {string} originUri
 * @returns {boolean}
 */
function isFileProtocolUri(originUri) {
    return typeof originUri === 'string' && originUri.trim().toLowerCase().startsWith('file:');
}

/**
 * 清理指定 GID 待执行的延迟 file_path 回填定时器
 * @param {string} gid
 */
function clearPendingFilePathTimer(gid) {
    const timer = pendingFilePathTimers.get(gid);
    if (timer) {
        clearTimeout(timer);
        pendingFilePathTimers.delete(gid);
    }
}

/**
 * 将 Aria2 下载完成后的 MinIO 剪切上传任务投递至并发受控队列
 * 继承原 aria2_complete.sh 的 5 槽位 flock 并发限流思路，避免大文件批量完成打满 storage 磁盘与带宽。
 * @param {number} minioId - video_minio 主键 ID
 * @param {() => Promise<void>} taskFn - 异步上传执行函数
 * @returns {boolean} 是否成功入队（同一 minioId 已在队列或上传中时返回 false）
 */
export function enqueueAria2Upload(minioId, taskFn) {
    if (activeUploadingMinioIds.has(minioId)) {
        __log.debug(`[MediaUploadQueue] Minio[${minioId}] is already queued or uploading, skip duplicate enqueue.`);
        return false;
    }
    activeUploadingMinioIds.add(minioId);
    const parentStore = Tracer.getStore();
    uploadQueue.push({
        minioId,
        run: taskFn,
        store: parentStore
    });
    drainUploadQueue();
    return true;
}

/**
 * 调度上传队列：按最新并发上限拉起待执行任务
 */
function drainUploadQueue() {
    const limit = getUploadConcurrencyLimit();
    while (runningUploadCount < limit && uploadQueue.length > 0) {
        const item = uploadQueue.shift();
        if (!item) break;
        runningUploadCount++;
        const traceContext = item.store ?? { traceId: Tracer.generateTraceId('ARIA2_UP') };
        Promise.resolve()
            .then(() => Tracer.run(traceContext, item.run))
            .catch(err => {
                __log.error(`[MediaUploadQueue] Uncaught error for minio[${item.minioId}]:`, err?.message ?? err);
            })
            .finally(() => {
                runningUploadCount = Math.max(0, runningUploadCount - 1);
                activeUploadingMinioIds.delete(item.minioId);
                drainUploadQueue();
            });
    }
}

/**
 * 获取当前上传队列观测快照（供排查与测试使用）
 * @returns {{ running: number, queued: number, activeMinioIds: number[], concurrency: number }}
 */
export function getAria2UploadQueueStatus() {
    return {
        running: runningUploadCount,
        queued: uploadQueue.length,
        activeMinioIds: Array.from(activeUploadingMinioIds),
        concurrency: getUploadConcurrencyLimit()
    };
}

/* ============================ 任务清理 ============================ */

/**
 * 移除指定的 Aria2 任务并清理本地临时文件
 * 清理动作导致的 FAILED 不应触发自动重试，因此此处联动取消已排期的重试。
 * @param {number} taskId - aria2_task 主键 ID
 * @returns {Promise<void>}
 */
export async function removeTask(taskId) {
    const minioId = await removeAria2Task(taskId);
    __isNotBlank(minioId) && cancelMinioRetry(minioId);
}

/* ============================ Aria2 生命周期事件处理 ============================ */

/**
 * 处理 Aria2 开始下载事件 (`aria2.onDownloadStart`)
 * 1. 将处于 PREPARED 状态的任务推进为 DOWNLOADING；
 * 2. 尝试立即获取真实保存路径 `files[0].path`；
 * 3. 若因 HTTP 302/Content-Disposition 握手尚未确定文件名，继承原 aria2_start.sh 经验，延迟 2s 补查回填一次。
 * @param {string} gid - Aria2 任务 GID
 * @returns {Promise<{ accepted: boolean, reason?: string, gid?: string, status?: number }>}
 */
export async function handleAria2DownloadStart(gid) {
    if (__isBlank(gid)) return { accepted: false, reason: 'blank_gid' };
    const task = await aria2TaskRep.selectByGid(gid);
    if (!task) {
        return { accepted: false, reason: 'unmanaged' };
    }

    if (task.status === MEDIA_ARIA2_TASK_STATUS.PREPARED) {
        await aria2TaskRep.updateStatusById(MEDIA_ARIA2_TASK_STATUS.DOWNLOADING, task.id);
    }

    let filePath = null;
    try {
        const taskInfo = await aria2Service.getTaskInfo(gid);
        filePath = taskInfo?.files?.[0]?.path ?? null;
    } catch (err) {
        __log.debug(`[${gid}] Query aria2 task info on start failed: ${err?.message ?? err}`);
    }

    if (__isNotBlank(filePath)) {
        if (filePath !== task.filePath) {
            __log.info(`[${gid}] Aria2 task started, update file path: ${filePath}`);
            await aria2TaskRep.updateFilePathById(filePath, task.id);
        }
        clearPendingFilePathTimer(gid);
    } else if (__isBlank(task.filePath) && !pendingFilePathTimers.has(gid)) {
        // 继承 aria2_start.sh 经验：等待约 2s 让 HTTP 重定向与文件名协商完成再补查一次
        const traceContext = Tracer.getStore() ?? { traceId: Tracer.generateTraceId('ARIA2_PATH') };
        const timer = setTimeout(() => {
            pendingFilePathTimers.delete(gid);
            Tracer.run(traceContext, async () => {
                try {
                    const latestTask = await aria2TaskRep.selectById(task.id);
                    if (!latestTask || __isNotBlank(latestTask.filePath)) return;
                    const delayedInfo = await aria2Service.getTaskInfo(gid);
                    const delayedPath = delayedInfo?.files?.[0]?.path;
                    if (__isNotBlank(delayedPath)) {
                        __log.info(`[${gid}] Delayed backfill aria2 file path: ${delayedPath}`);
                        await aria2TaskRep.updateFilePathById(delayedPath, task.id);
                    }
                } catch (err) {
                    __log.debug(`[${gid}] Delayed backfill aria2 file path failed: ${err?.message ?? err}`);
                }
            });
        }, START_FILE_PATH_BACKFILL_DELAY_MS);
        timer.unref?.();
        pendingFilePathTimers.set(gid, timer);
    }

    return { accepted: true, gid, status: MEDIA_ARIA2_TASK_STATUS.DOWNLOADING };
}

/**
 * 处理 Aria2 下载完成事件 (`aria2.onDownloadComplete` / `aria2.onBtDownloadComplete`)
 * 通过数据库 CAS 抢占保证 WebSocket、定时巡检与旧 HTTP 回调三方并发幂等，
 * 抢占成功后由 node-server 内部并发队列完成剪切上传至 MinIO、清理 .aria2、回填容量与视频状态刷新；
 * 若上传失败，以 `MINIO_STATUS_SOURCE.INGEST` 流转至 FAILED，自动触发 Redis 指数退避重试。
 * @param {string} gid - Aria2 任务 GID
 * @returns {Promise<{ accepted: boolean, reason?: string, gid?: string, minioId?: number, status?: number }>}
 */
export async function handleAria2DownloadComplete(gid) {
    if (__isBlank(gid)) return { accepted: false, reason: 'blank_gid' };
    const task = await aria2TaskRep.selectByGid(gid);
    if (!task) {
        return { accepted: false, reason: 'unmanaged' };
    }
    clearPendingFilePathTimer(gid);

    // 原子 CAS 抢占：仅允许 PREPARED / DOWNLOADING -> COMPLETE
    const { rows } = await aria2TaskRep.casUpdateStatusById(
        task.id,
        [MEDIA_ARIA2_TASK_STATUS.PREPARED, MEDIA_ARIA2_TASK_STATUS.DOWNLOADING],
        MEDIA_ARIA2_TASK_STATUS.COMPLETE,
        null
    );
    if (rows === 0) {
        __log.debug(`[${gid}] Aria2 task already handled (status=${task.status}), skip duplicate complete.`);
        return { accepted: false, reason: 'already_handled' };
    }

    // 拉取真实文件路径（Aria2 已清理历史记录时兜底回退到 task.filePath）
    let taskInfo = null;
    try {
        taskInfo = await aria2Service.getTaskInfo(gid);
    } catch (err) {
        __log.warn(`[${gid}] Fetch aria2 task info on complete failed, fallback to saved filePath. Cause: ${err?.message ?? err}`);
    }
    const filePath = taskInfo?.files?.[0]?.path || task.filePath;
    if (__isNotBlank(filePath) && filePath !== task.filePath) {
        await aria2TaskRep.updateFilePathById(filePath, task.id);
    }

    const minioInfo = await videoMinioRep.selectOneById(task.minioId);
    if (!minioInfo) {
        const msg = `Update aria2 task[${gid}] complete failed: Get task's minio[${task.minioId}] info failed.`;
        __log.error(msg);
        pushNotification({
            event: NOTIFICATION_EVENT.MEDIA_MINIO,
            title: 'Aria2 完成回调缺失 MinIO 记录告警',
            message: sanitizeAlertSummary(msg),
            extra: {
                action: 'aria2-minio-missing',
                level: NOTIFICATION_LEVEL.ERROR,
                stage: 'aria2-complete',
                errorCode: 'MINIO_NOT_FOUND',
                gid,
                minioId: task.minioId,
                errorSummary: sanitizeAlertSummary(msg)
            }
        }, 'MediaTaskService');
        return { accepted: false, reason: 'minio_not_found' };
    }
    if (minioInfo.status === MEDIA_MINIO_STATUS.COMPLETE || minioInfo.status === MEDIA_MINIO_STATUS.REMOVED) {
        __log.info(`[${gid}] Minio[${minioInfo.id}] already terminal (status=${minioInfo.status}), skip upload.`);
        return { accepted: false, reason: 'minio_terminal' };
    }

    if (__isBlank(filePath)) {
        const errMsg = `Aria2 task[${gid}] completed but file path is empty.`;
        __log.error(`[${gid}] ${errMsg}`);
        await aria2TaskRep.updateStatusById(MEDIA_ARIA2_TASK_STATUS.FAILED, task.id, errMsg);
        await transitionMinioStatus(minioInfo.id, MEDIA_MINIO_STATUS.FAILED, {
            source: MINIO_STATUS_SOURCE.INGEST,
            errorMessage: errMsg
        });
        await updateVideoStatusByVideoMinioStatus(minioInfo.videoId);
        return { accepted: false, reason: 'empty_file_path' };
    }

    __log.info(`[${gid}] Aria2 task download complete, enqueue MinIO upload: ${filePath} -> ${minioInfo.link}`);
    await transitionMinioStatus(minioInfo.id, MEDIA_MINIO_STATUS.UPLOADING, { source: MINIO_STATUS_SOURCE.ARIA2 });

    enqueueAria2Upload(minioInfo.id, async () => {
        try {
            const result = await moveLocalFileToMinio(filePath, minioInfo.link);
            if (result.ok) {
                // 尽量清理可能残留的 .aria2 断点文件（失败不影响上传成功状态）
                await removeRemoteFiles([`${filePath}.aria2`]).catch(err => {
                    __log.debug(`[${gid}] Ignore .aria2 cleanup error: ${err?.message ?? err}`);
                });
                await transitionMinioStatus(minioInfo.id, MEDIA_MINIO_STATUS.COMPLETE, {
                    source: MINIO_STATUS_SOURCE.INGEST
                });
                await tryBackfillObjectSize(minioInfo.id);
                await updateVideoStatusByVideoMinioStatus(minioInfo.videoId);
                __log.info(`[${gid}] Aria2 file moved to MinIO complete (minioId=${minioInfo.id}).`);
            } else {
                const errMsg = result.errorMessage || `Move to MinIO failed (code=${result.code}).`;
                __log.error(`[${gid}] ${errMsg}`);
                await transitionMinioStatus(minioInfo.id, MEDIA_MINIO_STATUS.FAILED, {
                    source: MINIO_STATUS_SOURCE.INGEST,
                    errorMessage: errMsg
                });
                await updateVideoStatusByVideoMinioStatus(minioInfo.videoId);
            }
        } catch (err) {
            const errMsg = `Move to MinIO exception: ${err?.message ?? String(err)}`;
            __log.error(`[${gid}] ${errMsg}`);
            await transitionMinioStatus(minioInfo.id, MEDIA_MINIO_STATUS.FAILED, {
                source: MINIO_STATUS_SOURCE.INGEST,
                errorMessage: errMsg
            }).catch(() => { });
            await updateVideoStatusByVideoMinioStatus(minioInfo.videoId).catch(() => { });
        }
    });

    return {
        accepted: true,
        gid,
        minioId: minioInfo.id,
        status: MEDIA_ARIA2_TASK_STATUS.COMPLETE
    };
}

/**
 * 处理 Aria2 下载失败事件 (`aria2.onDownloadError` / 巡检发现 error 或 GID 消失)
 * 通过数据库 CAS 抢占保证幂等，记录失败根因、清理残留本地文件并置 MinIO 为 FAILED 触发自动重试。
 * @param {string} gid - Aria2 任务 GID
 * @param {string|null} [reasonOverride=null] - 外部指定的失败原因（如巡检发现 GID 已消失）
 * @returns {Promise<{ accepted: boolean, reason?: string, gid?: string, minioId?: number, status?: number }>}
 */
export async function handleAria2DownloadError(gid, reasonOverride = null) {
    if (__isBlank(gid)) return { accepted: false, reason: 'blank_gid' };
    const task = await aria2TaskRep.selectByGid(gid);
    if (!task) {
        return { accepted: false, reason: 'unmanaged' };
    }
    clearPendingFilePathTimer(gid);

    let taskInfo = null;
    try {
        taskInfo = await aria2Service.getTaskInfo(gid);
    } catch (err) {
        __log.debug(`[${gid}] Fetch aria2 task info on error failed: ${err?.message ?? err}`);
    }

    let errorMsg = reasonOverride;
    if (__isBlank(errorMsg)) {
        const errCode = taskInfo?.errorCode;
        const errText = taskInfo?.errorMessage;
        if (__isNotBlank(errText) || __isNotBlank(errCode)) {
            errorMsg = `Aria2 download error${__isNotBlank(errCode) ? ` (code=${errCode})` : ''}: ${errText || 'Unknown error'}`;
        } else {
            errorMsg = 'Aria2 download failed.';
        }
    }

    // 原子 CAS 抢占：仅允许 PREPARED / DOWNLOADING -> FAILED
    const { rows } = await aria2TaskRep.casUpdateStatusById(
        task.id,
        [MEDIA_ARIA2_TASK_STATUS.PREPARED, MEDIA_ARIA2_TASK_STATUS.DOWNLOADING],
        MEDIA_ARIA2_TASK_STATUS.FAILED,
        errorMsg
    );
    if (rows === 0) {
        __log.debug(`[${gid}] Aria2 task already handled (status=${task.status}), skip duplicate error.`);
        return { accepted: false, reason: 'already_handled' };
    }

    const filePath = taskInfo?.files?.[0]?.path || task.filePath;
    if (__isNotBlank(filePath)) {
        if (filePath !== task.filePath) {
            await aria2TaskRep.updateFilePathById(filePath, task.id).catch(() => { });
        }
        await removeRemoteFiles([filePath, `${filePath}.aria2`]).catch(err => {
            __log.debug(`[${gid}] Cleanup failed aria2 temp files ignored: ${err?.message ?? err}`);
        });
    }

    const minioInfo = await videoMinioRep.selectOneById(task.minioId);
    if (minioInfo && minioInfo.status !== MEDIA_MINIO_STATUS.COMPLETE && minioInfo.status !== MEDIA_MINIO_STATUS.REMOVED) {
        __log.warn(`[${gid}] Aria2 task download failed, setup minio[${minioInfo.id}] status failed. Reason: ${errorMsg}`);
        await transitionMinioStatus(minioInfo.id, MEDIA_MINIO_STATUS.FAILED, {
            source: MINIO_STATUS_SOURCE.ARIA2,
            errorMessage: errorMsg
        });
        await updateVideoStatusByVideoMinioStatus(minioInfo.videoId);
    }

    return {
        accepted: true,
        gid,
        minioId: task.minioId,
        status: MEDIA_ARIA2_TASK_STATUS.FAILED
    };
}

/**
 * 向 Aria2Socket 注册实时下载事件监听（幂等，在 application 启动 `aria2SocketInitialize()` 之后调用）
 * @returns {boolean} 本次是否新注册了监听器
 */
export function registerAria2TaskListeners() {
    if (aria2ListenersRegistered) return false;
    const socket = getAria2Socket();
    socket.onEvent('onDownloadStart', gid => {
        return Tracer.run({ traceId: Tracer.generateTraceId('ARIA2_EVT') }, () => handleAria2DownloadStart(gid));
    });
    socket.onEvent('onDownloadComplete', gid => {
        return Tracer.run({ traceId: Tracer.generateTraceId('ARIA2_EVT') }, () => handleAria2DownloadComplete(gid));
    });
    socket.onEvent('onBtDownloadComplete', gid => {
        return Tracer.run({ traceId: Tracer.generateTraceId('ARIA2_EVT') }, () => handleAria2DownloadComplete(gid));
    });
    socket.onEvent('onDownloadError', gid => {
        return Tracer.run({ traceId: Tracer.generateTraceId('ARIA2_EVT') }, () => handleAria2DownloadError(gid));
    });
    aria2ListenersRegistered = true;
    __log.info('[MediaTask] Aria2 WebSocket event listeners registered.');
    return true;
}

/* ============================ 运行期定时轮询兜底 ============================ */

const ARIA2_IN_FLIGHT_STATUSES = [
    MEDIA_ARIA2_TASK_STATUS.PREPARED,
    MEDIA_ARIA2_TASK_STATUS.DOWNLOADING
];

/**
 * 定时巡检 Media 模块进行中的 Aria2 任务、滞留 UPLOADING 与滞留 PREPARED 孤儿记录（作为 WebSocket 实时事件的兜底双保险）
 * @param {AbortSignal} [signal] - 协同中止信号
 * @returns {Promise<{ checkedTasks: number, backfilledTasks: number, completedTasks: number, failedTasks: number, recoveredStaleUploading: number, recoveredStalePrepared: number }>}
 */
export async function syncMediaAria2Tasks(signal) {
    const summary = {
        checkedTasks: 0,
        backfilledTasks: 0,
        completedTasks: 0,
        failedTasks: 0,
        recoveredStaleUploading: 0,
        recoveredStalePrepared: 0
    };
    if (signal?.aborted) return summary;

    // 1. 对账处于 PREPARED / DOWNLOADING 的 Aria2 任务
    const { data: inFlightTasks } = await aria2TaskRep.selectByStatuses(ARIA2_IN_FLIGHT_STATUSES);
    if (__isNotEmptyArray(inFlightTasks)) {
        summary.checkedTasks = inFlightTasks.length;
        const gidStatusMap = await getGidStatusMap(inFlightTasks.map(t => t.gid));
        if (gidStatusMap === null) {
            __log.warn('[MediaAria2Sync] Aria2 unreachable, skip task reconciliation.');
        } else {
            for (const task of inFlightTasks) {
                if (signal?.aborted) break;
                const aria2Status = gidStatusMap.has(task.gid) ? gidStatusMap.get(task.gid) : undefined;
                if (aria2Status === undefined) continue;

                if (aria2Status === 'active') {
                    if (task.status === MEDIA_ARIA2_TASK_STATUS.PREPARED || __isBlank(task.filePath)) {
                        let filePath = task.filePath;
                        if (__isBlank(filePath)) {
                            try {
                                const info = await aria2Service.getTaskInfo(task.gid);
                                filePath = info?.files?.[0]?.path ?? null;
                            } catch (err) {
                                __log.debug(`[MediaAria2Sync] Backfill filePath query failed for gid=${task.gid}: ${err?.message ?? err}`);
                            }
                        }
                        if (__isNotBlank(filePath) || task.status === MEDIA_ARIA2_TASK_STATUS.PREPARED) {
                            await aria2TaskRep.updateStatusAndFilePathById(
                                task.id,
                                MEDIA_ARIA2_TASK_STATUS.DOWNLOADING,
                                filePath,
                                null
                            );
                            summary.backfilledTasks++;
                        }
                    }
                } else if (aria2Status === 'complete') {
                    __log.info(`[MediaAria2Sync] Detected completed aria2 task gid=${task.gid}, triggering ingest.`);
                    const res = await handleAria2DownloadComplete(task.gid);
                    if (res?.accepted) summary.completedTasks++;
                } else if (aria2Status === 'error' || aria2Status === 'removed' || aria2Status === null) {
                    const reason = aria2Status === null
                        ? 'Aria2 task GID not found during periodic sync.'
                        : (aria2Status === 'removed' ? 'Aria2 task was removed externally.' : null);
                    __log.warn(`[MediaAria2Sync] Detected dead aria2 task gid=${task.gid} (status=${aria2Status ?? 'not-found'}), marking failed.`);
                    const res = await handleAria2DownloadError(task.gid, reason);
                    if (res?.accepted) summary.failedTasks++;
                }
            }
        }
    }

    if (signal?.aborted) return summary;

    // 2. 巡检长时间滞留 UPLOADING 且不在内存活跃上传集合中的僵尸记录
    const staleMinutes = getStaleUploadingMinutes();
    const beforeTime = new Date(Date.now() - staleMinutes * 60 * 1000);
    const { data: staleUploading } = await videoMinioRep.selectStaleByStatuses([MEDIA_MINIO_STATUS.UPLOADING], beforeTime);
    if (__isNotEmptyArray(staleUploading)) {
        for (const item of staleUploading) {
            if (signal?.aborted) break;
            if (activeUploadingMinioIds.has(item.id)) continue;
            if (isFileProtocolUri(item.originUri)) continue;
            const errMsg = `MinIO upload stale (stuck in UPLOADING for over ${staleMinutes} minutes without active upload task).`;
            __log.warn(`[MediaAria2Sync] Minio[${item.id}] ${errMsg}`);
            await transitionMinioStatus(item.id, MEDIA_MINIO_STATUS.FAILED, {
                source: MINIO_STATUS_SOURCE.RECOVERY,
                errorMessage: errMsg
            });
            await updateVideoStatusByVideoMinioStatus(item.videoId);
            summary.recoveredStaleUploading++;
        }
    }

    // 3. 巡检长时间滞留 PREPARED 且无在途 aria2_task 的孤儿记录（防止运行期入库异常或队列中断造成永久卡死）
    if (!signal?.aborted) {
        const stalePreparedMinutes = getStalePreparedMinutes();
        const beforePreparedTime = new Date(Date.now() - stalePreparedMinutes * 60 * 1000);
        const { data: stalePrepared } = await videoMinioRep.selectStaleByStatuses([MEDIA_MINIO_STATUS.PREPARED], beforePreparedTime);
        if (__isNotEmptyArray(stalePrepared)) {
            const { data: relatedTasks } = await aria2TaskRep.selectByMinioIds(stalePrepared.map(item => item.id));
            const minioIdsWithInFlightTask = new Set((relatedTasks ?? [])
                .filter(task => ARIA2_IN_FLIGHT_STATUSES.includes(task.status))
                .map(task => task.minioId));
            for (const item of stalePrepared) {
                if (signal?.aborted) break;
                if (activeUploadingMinioIds.has(item.id)) continue;
                if (minioIdsWithInFlightTask.has(item.id)) continue;
                if (isFileProtocolUri(item.originUri)) continue;
                const errMsg = `MinIO ingest stale (stuck in PREPARED for over ${stalePreparedMinutes} minutes without active download task).`;
                __log.warn(`[MediaAria2Sync] Minio[${item.id}] ${errMsg}`);
                await transitionMinioStatus(item.id, MEDIA_MINIO_STATUS.FAILED, {
                    source: MINIO_STATUS_SOURCE.RECOVERY,
                    errorMessage: errMsg
                });
                await updateVideoStatusByVideoMinioStatus(item.videoId);
                summary.recoveredStalePrepared++;
            }
        }
    }

    if (
        summary.completedTasks > 0
        || summary.failedTasks > 0
        || summary.recoveredStaleUploading > 0
        || summary.recoveredStalePrepared > 0
        || summary.backfilledTasks > 0
    ) {
        __log.info(`[MediaAria2Sync] Reconcile done: checked=${summary.checkedTasks}, backfilled=${summary.backfilledTasks}, completed=${summary.completedTasks}, failed=${summary.failedTasks}, staleUploading=${summary.recoveredStaleUploading}, stalePrepared=${summary.recoveredStalePrepared}.`);
    }
    return summary;
}

/* ============================ 旧 HTTP 回调轻量兼容入口 ============================ */

const CAN_UPDATE_ARIA2_TASK_STATUS = [
    MEDIA_ARIA2_TASK_STATUS.COMPLETE,
    MEDIA_ARIA2_TASK_STATUS.FAILED,
    MEDIA_ARIA2_TASK_STATUS.DOWNLOADING
];

/**
 * 接收并处理外部 Aria2 回调的轻量唤醒入口（兼容过渡期旧脚本调用）
 * - 内部委托给 `handleAria2DownloadStart` / `handleAria2DownloadComplete` / `handleAria2DownloadError`（带 CAS 幂等防重）；
 * - 固定返回 `null`，不再向外部脚本下发 `{ file, link, id }`，避免未下线的旧 `aria2_complete.sh` 重复执行 `mc mv` 与 `/updateStorageStatus`。
 * @param {string} gid - 任务 GID
 * @param {number|string} status - 目标状态
 * @returns {Promise<null>}
 */
export async function updateTaskStatus(gid, status) {
    const taskStatus = parseInt(String(status));
    CAN_UPDATE_ARIA2_TASK_STATUS.includes(taskStatus) || __throwMessage('Invalid aria2 task status.');

    if (MEDIA_ARIA2_TASK_STATUS.DOWNLOADING === taskStatus) {
        await handleAria2DownloadStart(gid);
        return null;
    }
    if (MEDIA_ARIA2_TASK_STATUS.COMPLETE === taskStatus) {
        await handleAria2DownloadComplete(gid);
        return null;
    }
    if (MEDIA_ARIA2_TASK_STATUS.FAILED === taskStatus) {
        await handleAria2DownloadError(gid);
        return null;
    }
    return null;
}
