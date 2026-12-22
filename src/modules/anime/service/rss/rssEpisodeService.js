import {
    EPISODE_STATUS,
    EPISODE_FAILED_STATUS,
    EPISODE_FAILED_AI_STATUS,
    EPISODE_FAILED_REASON,
    CAN_NOT_RETRY_FAILED_EPISODE_STATUS,
    TASK_STATUS
} from "#modules/anime/constants/rssTaskStatusConst.js";
import { extractEpisodeFileWithQwen } from "#modules/agent/service/qwenAgentService.js";
import { getMinioClient } from "#core/instance/minioClient.js";
import rssEpisodeRep from "#modules/anime/repository/rss/rssEpisodeRep.js";
import rssTaskRep from "#modules/anime/repository/rss/rssTaskRep.js";
import { getEpisodeMatches } from "#modules/anime/service/rss/rssResultService.js";
import path, { join } from 'path';
import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from "#modules/notification/constants/notificationConst.js";
import { sanitizeAlertSummary } from "#modules/notification/utils/notificationUtil.js";
import { Tracer } from "#core/infra/tracer.js";
import {
    convertMkvToMp4, extractMkvFonts, extractMkvSubtitles,
    moveRemoteFileToMinio, removeRemoteEmptyFolders,
    removeRemoteFiles
} from "#modules/ssh/sshExecutorService.js";
import { backfillSubtitleFonts, resolveEpisodeSubtitle } from "#modules/anime/service/rss/rssSubtitleService.js";
import { insertFont, matchSubtitleFont } from "#modules/anime/service/rss/rssFontsService.js";
import rssSubscribeRep from "#modules/anime/repository/rss/rssSubscribeRep.js";
import { deleteTorrent, torrentInfo } from "#modules/download/qbitorrentService.js";

/** 统一串行解析/重试队列（防止自动解析与手动重试并发争抢同一文件） */
let episodeResolveQueue = Promise.resolve();

/**
 * 将剧集解析或重试任务投递到全局串行队列中执行，保留当前 Tracer 上下文
 * @template T
 * @param {() => Promise<T>} fn - 异步执行函数
 * @returns {Promise<T>}
 */
export function runInEpisodeResolveQueue(fn) {
    const store = Tracer.getStore();
    const current = episodeResolveQueue.then(() => Tracer.run(store, fn));
    episodeResolveQueue = current.catch(() => { });
    return current;
}

/**
 * 剧集单文件处理结构化错误（携带失败原因码与中间上下文）
 */
export class EpisodeProcessError extends Error {
    /**
     * @param {string} reason - 失败原因枚举 (EPISODE_FAILED_REASON)
     * @param {string} message - 可读错误描述
     * @param {{ episode?: string|null, minioLink?: string|null, fileName?: string|null, episodeId?: number|null }} [context={}]
     */
    constructor(reason, message, context = {}) {
        super(message);
        this.name = 'EpisodeProcessError';
        this.reason = reason;
        this.episode = context.episode ?? null;
        this.minioLink = context.minioLink ?? null;
        this.fileName = context.fileName ?? null;
        this.episodeId = context.episodeId ?? null;
    }
}

const MINIO_MOVE_STATUS_MAP = Object.freeze({
    [-2]: 'Generate executor failed.',
    [-1]: 'Minio client not ready.',
    0: 'SUCCESS',
    1: 'Execute script failed.',
    124: 'Execute script timed out.',
    255: 'Script execution missing params.'
});

/**
 * 校验文件扩展名是否为动画视频格式
 * @param {string} ext - 文件扩展名 (如 `.mp4`, `.mkv`)
 * @returns {boolean}
 */
export function isFileExtAnime(ext) {
    const reg = __env.get('rss.animeExtRegex');
    if (__isBlank(reg)) {
        __log.warn(`[RssEpisode] Get rss anime ext regex empty. Skipped validate file ext.`);
        return true;
    }
    try {
        return new RegExp(reg, 'i').test(ext);
    } catch (error) {
        __log.error(`[RssEpisode] Validate anime ext failed. Regex: ${reg}`, error);
        return false;
    }
}

/**
 * 根据配置的正则表达式匹配提取文件名中的集数/话数
 * @param {string} file - 文件名
 * @returns {string|null} 集数字符串或 null
 */
export function getAnimeEpisode(file) {
    let episode = null;
    getEpisodeMatches().some(match => {
        const exec = new RegExp(match, 'i').exec(file);
        if (exec !== null) {
            episode = exec[1];
            return true;
        }
        return false;
    });
    return episode;
}

/**
 * 生成 MinIO 对象存储目标路径
 * @param {string} season - 季度 (如 '2026-10')
 * @param {string} animeName - 动画名称
 * @param {string|number} episode - 话数
 * @param {string} ext - 文件扩展名
 * @returns {string} 目标 MinIO 路径
 */
export function generateMinioLink(season, animeName, episode, ext) {
    return `/anime/${season}/${animeName}/${animeName} - ${episode}${ext}`;
}

/**
 * 获取剧集 MinIO 存储访问相对链接
 * @deprecated no used
 * @param {number} episodeId - 剧集 ID
 * @returns {Promise<string>}
 */
export async function generateMinioSharedLink(episodeId) {
    const episode = await rssEpisodeRep.selectOneById(episodeId);
    if (!episode) {
        __throwMessage('Episode not found.');
    }
    return episode.link;
}

/**
 * 删除单条剧集记录（同时清理 MinIO 对象存储文件）
 * @param {number} episodeId - 剧集 ID
 * @returns {Promise<ExecResult>}
 */
export async function deleteOneEpisode(episodeId) {
    const episode = await rssEpisodeRep.selectOneById(episodeId);
    if (!episode) {
        __throwMessage('Episode not found.');
    }
    const canDelStatus = [EPISODE_STATUS.COMPLETE, EPISODE_STATUS.FAILED];
    if (!canDelStatus.includes(episode.status)) {
        __throwMessage('Episode cannot delete.');
    }
    if (EPISODE_STATUS.FAILED === episode.status) {
        // failed episode, directly delete
        return rssEpisodeRep.deleteOneById(episodeId);
    }
    // delete minio object first
    const client = getMinioClient();
    if (!client?.ready()) {
        __throwMessage('Minio client not ready.');
    }
    await client.deleteObject(episode.link);
    return rssEpisodeRep.deleteOneById(episodeId);
}

/**
 * 批量删除剧集记录（同时清理 MinIO 对象存储文件）
 * @param {Array<number>} episodeIds - 剧集 ID
 * @returns {Promise<{rows: number}>}
 */
export async function deleteEpisodeBatch(episodeIds) {
    if (__isEmptyArray(episodeIds)) return { rows: 0 };
    let result = 0;
    for (const episodeId of episodeIds) {
        try {
            const { rows } = await deleteOneEpisode(episodeId);
            result += rows;
        } catch (ignored) {
        }
    }
    return { rows: result };
}

/**
 * 统一单视频文件处理流水线（供正常任务解析与异常剧集重试共享）
 * 严格遵循顺序：格式校验 -> 集数解析 -> 查重拦截 -> MKV 抽字幕/字体 -> MKV 转 MP4 -> 占位入库 -> 上传 MinIO -> 标记完成
 * @param {Object} ctx - 处理上下文
 * @param {number} ctx.rssTaskId - 种子任务 ID
 * @param {number} ctx.rssSubsId - 订阅 ID
 * @param {{ name: string, season: string }} ctx.rssSubs - 订阅元数据
 * @param {string} ctx.rootPath - 本地根目录
 * @param {string} ctx.fileName - 相对文件路径
 * @param {string|null} [ctx.presetEpisode=null] - 预设/人工修正集数（为空时自动解析）
 * @param {boolean} [ctx.streamProgress=false] - 是否通过 Tracer 输出流式进度
 * @param {(newFileName: string) => Promise<void>} [ctx.onFileNameChanged] - MKV 转 MP4 后文件名变更回调
 * @returns {Promise<{ episodeId: number, episode: string, minioLink: string, filePath: string, fileName: string }>}
 */
export async function processSingleEpisodeFile(ctx) {
    const {
        rssTaskId,
        rssSubsId,
        rssSubs,
        rootPath,
        presetEpisode = null,
        streamProgress = false,
        onFileNameChanged = null
    } = ctx;

    let fileName = ctx.fileName;
    const simpleFileName = path.basename(fileName);
    let ext = path.extname(simpleFileName);
    let filePath = join(rootPath, fileName);
    const animeName = rssSubs.name;

    if (!isFileExtAnime(ext)) {
        throw new EpisodeProcessError(
            EPISODE_FAILED_REASON.UNKNOWN,
            `Not a video file: ${fileName}`,
            { fileName }
        );
    }

    // 1. 先解析集数（使用 __isNotBlank 避免空字符串 "" 绕过 ??=）
    let episode = __isNotBlank(presetEpisode) ? String(presetEpisode).trim() : getAnimeEpisode(simpleFileName);
    if (__isBlank(episode)) {
        // 阶段 3 预留：本地小模型同步/兜底解析入口（当前默认返回 null）
        episode = await resolveEpisodeWithAiFallback({
            rssTaskId,
            rssSubsId,
            animeName,
            fileName,
            simpleFileName
        });
    }
    if (__isBlank(episode)) {
        __log.error(`[RssEpisode] Task[${rssTaskId}] resolve episode failed: ${filePath}`);
        throw new EpisodeProcessError(
            EPISODE_FAILED_REASON.RESOLVE_FAILED,
            `Unable to resolve episode from file name: ${simpleFileName}`,
            { fileName }
        );
    }

    // 2. 先查重（忽略此前上传失败的 FAILED 占位行，避免重试死锁）
    const exists = await rssEpisodeRep.selectExistsBySubsIdAndEpisode(rssSubsId, episode);
    if (exists) {
        __log.error(`[RssEpisode] Task[${rssTaskId}] episode[${episode}] already exists: ${filePath}`);
        throw new EpisodeProcessError(
            EPISODE_FAILED_REASON.EPISODE_EXISTS,
            `Episode [${episode}] already exists.`,
            { episode, fileName }
        );
    }

    // 3. MKV 内嵌字幕与字体抽取（此时已持有确定集数）
    if (__env.get('rss.extractMkvSubtitle.enable', false) && ext.toLowerCase() === '.mkv') {
        const mkvFileName = filePath;
        __log.info(`[RssEpisode] Task[${rssTaskId}] file is mkv, extracting subtitles: ${mkvFileName}`);
        const { result: extractSubtitles, code: extractSubtitleCode } = await extractMkvSubtitles(mkvFileName);
        if (extractSubtitleCode < 100) {
            __log.warn(`[RssEpisode] Task[${rssTaskId}] extract mkv subtitle failed. Code: ${extractSubtitleCode}`);
            throw new EpisodeProcessError(
                EPISODE_FAILED_REASON.EXTRACT_SUBTITLE_FAILED,
                `Extract MKV subtitles failed (code: ${extractSubtitleCode}).`,
                { episode, fileName }
            );
        }

        const subtitleCount = extractSubtitles.length;
        if (subtitleCount > 0) {
            const subtitleFilePath = mkvFileName + '.subtitle';
            __log.info(`[RssEpisode] Task[${rssTaskId}] extracted ${subtitleCount} subtitles: ${subtitleFilePath}`);

            const { result: extractFonts, code: extractFontCode } = await extractMkvFonts(mkvFileName);
            if (extractFontCode < 100) {
                __log.warn(`[RssEpisode] Task[${rssTaskId}] extract mkv fonts failed. Code: ${extractFontCode}`);
                throw new EpisodeProcessError(
                    EPISODE_FAILED_REASON.EXTRACT_FONTS_FAILED,
                    `Extract MKV fonts failed (code: ${extractFontCode}).`,
                    { episode, fileName }
                );
            }
            const fontsFilePath = mkvFileName + '.font';
            __log.info(`[RssEpisode] Task[${rssTaskId}] extracted ${extractFonts.length} fonts: ${fontsFilePath}`);

            let hasFailed = false;
            for (const { file: subtitleFile } of extractSubtitles) {
                const resolveResult = await resolveEpisodeSubtitle(
                    rssTaskId, rssSubsId, subtitleFile, subtitleFilePath,
                    rssSubs.season, animeName, subtitleFile, episode
                );
                if (!resolveResult.fileRemoved) {
                    hasFailed = true;
                } else if (resolveResult.missingFonts.length > 0) {
                    __log.info(`[RssEpisode] Task[${rssTaskId}] subtitle missing fonts:`, ...resolveResult.missingFonts);
                    const backfillFonts = {};
                    for (const missingFont of resolveResult.missingFonts) {
                        const matchFont = matchSubtitleFont(missingFont, extractFonts);
                        if (matchFont && await insertFont(matchFont.fontName, matchFont.file, fontsFilePath)) {
                            backfillFonts[missingFont] = matchFont.fontName;
                        }
                    }
                    await backfillSubtitleFonts(resolveResult.subtitleId, backfillFonts);
                }
            }
            if (!hasFailed) {
                __log.info(`[RssEpisode] Task[${rssTaskId}] all extracted subtitles resolved, removing temp folders:`, subtitleFilePath, fontsFilePath);
                await removeRemoteEmptyFolders([subtitleFilePath, fontsFilePath]);
            } else {
                __log.warn(`[RssEpisode] Task[${rssTaskId}] some extracted subtitles failed to resolve: ${subtitleFilePath}`);
            }
        }
    }

    // 4. MKV 转 MP4
    if (__env.get('rss.convertMkvToMp4.enable', false) && ext.toLowerCase() === '.mkv') {
        const mp4FileName = fileName.substring(0, fileName.length - 4) + '.mp4';
        const mp4FilePath = join(rootPath, mp4FileName);
        __log.info(`[RssEpisode] Task[${rssTaskId}] converting mkv to mp4: ${filePath} -> ${mp4FilePath}`);
        streamProgress && Tracer.tryStreamMessage('Try to convert mkv file to mp4.');
        const convertResult = await convertMkvToMp4(filePath, mp4FilePath);
        if (convertResult === 0) {
            streamProgress && Tracer.tryStreamMessage('Convert mkv file to mp4 success.');
            const originFilePath = filePath;
            fileName = mp4FileName;
            filePath = mp4FilePath;
            ext = '.mp4';
            if (typeof onFileNameChanged === 'function') {
                await onFileNameChanged(mp4FileName);
            }
            __log.info(`[RssEpisode] Task[${rssTaskId}] convert to mp4 success, removing origin mkv: ${originFilePath}`);
            await removeRemoteFiles([originFilePath]);
        } else {
            throw new EpisodeProcessError(
                EPISODE_FAILED_REASON.CONVERT_MKV_TO_MP4_FAILED,
                `Convert MKV to MP4 failed (code: ${convertResult}).`,
                { episode, fileName }
            );
        }
    }

    // 5. 生成 MinIO 链接并写入/复用 PREPARED 占位记录
    const minioLink = generateMinioLink(rssSubs.season, animeName, episode, ext);
    __log.info(`[RssEpisode] Task[${rssTaskId}] prepared episode[${episode}]: ${filePath} ==> ${minioLink}`);
    const { lastId, rows } = await rssEpisodeRep.upsertPreparedEpisode({
        rssTaskId,
        rssSubsId,
        episode,
        minioLink,
        status: EPISODE_STATUS.PREPARED
    });
    if (rows === 0 || !lastId) {
        __log.error(`[RssEpisode] Task[${rssTaskId}] insert episode[${episode}] conflicted: ${minioLink}`);
        throw new EpisodeProcessError(
            EPISODE_FAILED_REASON.EPISODE_EXISTS,
            `Episode [${episode}] already exists on insert.`,
            { episode, minioLink, fileName }
        );
    }

    // 6. 统一由 node-server 通过 SSH 将远端文件剪切上传至 MinIO
    streamProgress && Tracer.tryStreamMessage(`Uploading episode [${episode}] to MinIO.`);
    const code = await executeMoveFileToMinio(filePath, minioLink);
    if (code === 0) {
        await rssEpisodeRep.updateStatusById(lastId, EPISODE_STATUS.COMPLETE);
        streamProgress && Tracer.tryStreamMessage(`Episode [${episode}] upload complete.`);
        return { episodeId: lastId, episode, minioLink, filePath, fileName };
    }

    await rssEpisodeRep.updateStatusById(lastId, EPISODE_STATUS.FAILED);
    const errText = MINIO_MOVE_STATUS_MAP[code] || `UNKNOWN_ERROR_${code}`;
    throw new EpisodeProcessError(
        EPISODE_FAILED_REASON.UPLOAD_MINIO_FAILED,
        `Upload to MinIO failed: ${errText} (code: ${code})`,
        { episode, minioLink, fileName, episodeId: lastId }
    );
}

/**
 * 重试解析并入库失败的异常剧集（带 CAS 防重入锁、共享串行队列与统一流水线）
 * @param {number} failedEpisodeId - 异常剧集记录主键 ID
 * @returns {Promise<void>}
 */
export async function retryFailedEpisode(failedEpisodeId) {
    const failed = await rssEpisodeRep.selectOneFailedById(failedEpisodeId);
    if (!failed) {
        __throwMessage('Failed episode not found.');
    }

    if (CAN_NOT_RETRY_FAILED_EPISODE_STATUS.includes(failed.status)) {
        __throwMessage('Failed episode cannot retry.');
    }

    // CAS 原子抢锁：防止前端连点或并发重复执行
    const { rows: locked } = await rssEpisodeRep.casUpdateFailedStatus(
        failedEpisodeId,
        [EPISODE_FAILED_STATUS.PENDING, EPISODE_FAILED_STATUS.IGNORED],
        EPISODE_FAILED_STATUS.RETRYING
    );
    if (locked === 0) {
        __throwMessage('Failed episode is already retrying or resolved.');
    }

    return runInEpisodeResolveQueue(async () => {
        const rssTaskId = failed.rssTaskId;
        const rssSubsId = failed.rssSubsId;
        const rootPath = failed.rootPath;
        let currentFileName = failed.fileName;

        try {
            const rssSubs = await rssSubscribeRep.selectOneById(rssSubsId);
            if (!rssSubs) {
                throw new EpisodeProcessError(
                    EPISODE_FAILED_REASON.UNKNOWN,
                    'Rss subscribe not found.',
                    { fileName: currentFileName }
                );
            }

            const result = await processSingleEpisodeFile({
                rssTaskId,
                rssSubsId,
                rssSubs,
                rootPath,
                fileName: currentFileName,
                presetEpisode: failed.episode,
                streamProgress: true,
                onFileNameChanged: async (mp4FileName) => {
                    currentFileName = mp4FileName;
                    await rssEpisodeRep.updateFailedEpisodeFileNameById(mp4FileName, failedEpisodeId);
                }
            });

            // 修复成功：更新 status = RESOLVED，保留原始 reason 便于审计
            await rssEpisodeRep.markFailedResolved(failedEpisodeId, {
                episode: result.episode,
                minioLink: result.minioLink,
                fileName: result.fileName
            });

            // 检查同任务下是否已无未解决异常，若有则尝试自动将任务推进至 COMPLETE
            await tryAutoCompleteParentTask(rssTaskId);
        } catch (err) {
            const reason = err instanceof EpisodeProcessError ? err.reason : EPISODE_FAILED_REASON.UNKNOWN;
            const errorMessage = (typeof err?.msg === 'string' && err.msg.trim())
                ? err.msg.trim()
                : (typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : String(err));
            const episode = err instanceof EpisodeProcessError ? err.episode : failed.episode;
            const minioLink = err instanceof EpisodeProcessError ? err.minioLink : failed.minioLink;
            const fileName = (err instanceof EpisodeProcessError && err.fileName) ? err.fileName : currentFileName;

            await rssEpisodeRep.markFailedRetryFailed(failedEpisodeId, {
                reason,
                errorMessage,
                episode,
                minioLink,
                fileName
            });
            __throwMessage(errorMessage);
        }
    });
}

/**
 * 忽略指定异常剧集（如 NCOP/PV/CM 等非正片视频），不再计入未处理角标
 * @param {number} failedEpisodeId - 异常剧集 ID
 * @returns {Promise<void>}
 */
export async function ignoreFailedEpisode(failedEpisodeId) {
    const failed = await rssEpisodeRep.selectOneFailedById(failedEpisodeId);
    if (!failed) {
        __throwMessage('Failed episode not found.');
    }
    const { rows } = await rssEpisodeRep.ignoreFailedEpisodeById(failedEpisodeId);
    if (rows === 0) {
        __throwMessage('Failed episode cannot be ignored in current status.');
    }
    await tryAutoCompleteParentTask(failed.rssTaskId);
}

/**
 * 当同一任务下所有异常记录均已解决/忽略时，尝试自动完成父任务并清理 qBittorrent 种子
 * @param {number} rssTaskId - 种子任务 ID
 * @returns {Promise<void>}
 */
async function tryAutoCompleteParentTask(rssTaskId) {
    try {
        const remaining = await rssEpisodeRep.countUnresolvedFailedByTaskId(rssTaskId);
        if (remaining > 0) return;

        const task = await rssTaskRep.selectById(rssTaskId);
        if (!task || ![TASK_STATUS.PARTIALLY_COMPLETE, TASK_STATUS.RESOLVE_FAILED].includes(task.status)) {
            return;
        }
        const hash = task.hash;
        if (hash) {
            const info = await torrentInfo(hash).catch(() => null);
            if (info && info.progress === 1) {
                await deleteTorrent(info.hash || hash).catch(e => {
                    __log.warn(`[RssEpisode] Auto-complete deleteTorrent failed for task[${rssTaskId}]:`, e?.message ?? e);
                });
            }
        }
        await rssTaskRep.updateStatusById(rssTaskId, TASK_STATUS.COMPLETE, null);
        __log.info(`[RssEpisode] All failed episodes cleared for task[${rssTaskId}], parent task marked COMPLETE.`);
    } catch (err) {
        __log.warn(`[RssEpisode] tryAutoCompleteParentTask[${rssTaskId}] skipped:`, err?.message ?? err);
    }
}

/**
 * 调用远端命令将本地剧集移动至 MinIO
 * @param {string} filePath - 本地物理路径
 * @param {string} minioLink - MinIO 相对路径
 * @returns {Promise<number>} 执行状态码 (0 为成功)
 */
async function executeMoveFileToMinio(filePath, minioLink) {
    const client = getMinioClient();
    if (!client.ready()) {
        logAndPushNotification(`Upload minio object failed. Cause client not ready.`);
        return -1;
    }
    const suitableMinioLink = client.generateSuitableMinioLink(minioLink);
    return await moveRemoteFileToMinio(filePath, suitableMinioLink);
}

/**
 * 修正更新异常剧集的信息
 * @param {Object} data - 修正载荷
 * @returns {Promise<void>}
 */
export async function updateFailedEpisode(data) {
    const { rows } = await rssEpisodeRep.updateFailedEpisodeById(data);
    if (rows === 0) {
        __throwMessage('Failed.');
    }
}

/**
 * 删除指定的异常剧集记录
 * @param {number} failedEpisodeId - 异常剧集 ID
 * @returns {Promise<ExecResult>}
 */
export async function deleteOneFailedEpisode(failedEpisodeId) {
    const taskExists = await rssEpisodeRep.selectFailedTaskExistsById(failedEpisodeId);
    if (taskExists) {
        __throwMessage('Task exists, cannot delete.');
    }
    return rssEpisodeRep.deleteOneFailedById(failedEpisodeId);
}

/**
 * 删除指定的异常剧集记录
 * @param {Array<number>} failedEpisodeIds - 异常剧集 ID 集合
 * @returns {Promise<{rows: number}>}
 */
export async function deleteFailedEpisodeBatch(failedEpisodeIds) {
    if (__isEmptyArray(failedEpisodeIds)) return { rows: 0 };
    let result = 0;
    for (const failedEpisodeId of failedEpisodeIds) {
        try {
            const { rows } = await deleteOneFailedEpisode(failedEpisodeId);
            result += rows;
        } catch (ignored) {
        }
    }
    return { rows: result };
}

/**
 * 记录错误日志并推送到前端通知
 * @param {string} message - 错误信息
 */
function logAndPushNotification(message) {
    __log.error(message);
    const errorSummary = sanitizeAlertSummary(message);
    pushNotification({
        event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
        title: '番剧剧集上传 MinIO 失败告警',
        message: errorSummary,
        extra: {
            action: 'minio-upload-failed',
            level: NOTIFICATION_LEVEL.ERROR,
            stage: 'minio-upload',
            errorCode: 'MINIO_CLIENT_NOT_READY',
            errorSummary
        }
    }, 'RssEpisodeService');
}

/* ================= 阶段 3：本地小模型 (Qwen2.5-3B) 兜底能力 ================= */

/**
 * 单视频文件正则未命中时的同步 AI 集数解析兜底（默认关闭，需通过 rss.episodeBackfill.syncFallbackEnable 显式开启）
 * @param {Object} context - 文件与订阅上下文
 * @param {number} context.rssTaskId - 任务 ID
 * @param {number} context.rssSubsId - 订阅 ID
 * @param {string} context.animeName - 番剧名称
 * @param {string} context.fileName - 相对文件路径
 * @param {string} context.simpleFileName - 文件基名
 * @returns {Promise<string|null>} 提取出的合法单集集数或 null
 */
export async function resolveEpisodeWithAiFallback(context) {
    if (!__env.get('rss.episodeBackfill.syncFallbackEnable', false)) {
        return null;
    }
    const timeout = Number(__env.get('rss.episodeBackfill.timeout', 30000)) || 30000;
    try {
        const { data: recentRows } = await rssEpisodeRep.selectRecentEpisodesBySubsId(context.rssSubsId, 10);
        const existingEpisodes = (recentRows || []).map(r => r.episode);
        const aiResult = await extractEpisodeFileWithQwen(
            {
                animeName: context.animeName,
                fileName: context.fileName,
                simpleFileName: context.simpleFileName,
                existingEpisodes
            },
            { timeout }
        );
        if (aiResult.category === 'episode' && aiResult.episode) {
            __log.info(`[RssEpisode][AI] Sync fallback resolved episode=${aiResult.episode} for file: ${context.simpleFileName}`);
            return aiResult.episode;
        }
        return null;
    } catch (err) {
        __log.warn(`[RssEpisode][AI] Sync fallback failed for file[${context?.simpleFileName}]:`, err?.message ?? err);
        return null;
    }
}

/**
 * 异步批量扫描 rss_episode_failed (status=PENDING, reason=RESOLVE_FAILED, ai_status=0)
 * 严格串行（并发 1）调用本地 Qwen2.5-3B：
 * - 识别为 NCOP/NCED/PV/CM 等非正片：标记 ai_episode='EXTRA', ai_status=UNRESOLVABLE（若 autoIgnoreExtra=true 则自动忽略）；
 * - 识别出合法单集号：回填 ai_episode 与 ai_status=RESOLVED（默认保守模式供人工确认；若 autoRetryFailed=true 则自动填入并触发重试）；
 * - 无法识别：标记 ai_status=UNRESOLVABLE 防止重复唤醒推理。
 * @param {AbortSignal} [signal] - 定时任务协同取消信号
 * @param {{ batchSize?: number, timeout?: number, autoRetryFailed?: boolean, autoIgnoreExtra?: boolean }} [options={}] - 批次与执行选项
 * @returns {Promise<{ processed: number, resolved: number, ignored: number, unresolvable: number, skipped: number }>}
 */
export async function backfillFailedEpisodesWithAi(signal, options = {}) {
    const cfg = __env.get('rss.episodeBackfill', {});
    const batchSize = Number(options.batchSize ?? cfg.batchSize) || 20;
    const timeout = Number(options.timeout ?? cfg.timeout) || 30000;
    const autoRetryFailed = options.autoRetryFailed ?? cfg.autoRetryFailed ?? false;
    const autoIgnoreExtra = options.autoIgnoreExtra ?? cfg.autoIgnoreExtra ?? false;

    const { data: rows } = await rssEpisodeRep.selectPendingAiFailedEpisodes(batchSize);
    if (!rows || rows.length === 0) {
        return { processed: 0, resolved: 0, ignored: 0, unresolvable: 0, skipped: 0 };
    }

    let processed = 0;
    let resolved = 0;
    let ignored = 0;
    let unresolvable = 0;
    let skipped = 0;

    const subsCache = new Map();
    const recentEpCache = new Map();

    for (const row of rows) {
        if (signal?.aborted) {
            __log.warn('[RssEpisode][AI] Failed episode backfill aborted by signal.');
            break;
        }
        processed++;

        try {
            let rssSubs = subsCache.get(row.rssSubsId);
            if (rssSubs === undefined) {
                rssSubs = await rssSubscribeRep.selectOneById(row.rssSubsId);
                subsCache.set(row.rssSubsId, rssSubs ?? null);
            }

            let existingEpisodes = recentEpCache.get(row.rssSubsId);
            if (existingEpisodes === undefined) {
                const { data: recentRows } = await rssEpisodeRep.selectRecentEpisodesBySubsId(row.rssSubsId, 10);
                existingEpisodes = (recentRows || []).map(r => r.episode);
                recentEpCache.set(row.rssSubsId, existingEpisodes);
            }

            const simpleFileName = path.basename(row.fileName || '');
            const aiResult = await extractEpisodeFileWithQwen(
                {
                    animeName: rssSubs?.name || '',
                    fileName: row.fileName,
                    simpleFileName,
                    existingEpisodes
                },
                { timeout, signal }
            );

            if (aiResult.category === 'extra') {
                await rssEpisodeRep.updateFailedAiResult(row.id, 'EXTRA', EPISODE_FAILED_AI_STATUS.UNRESOLVABLE);
                ignored++;
                __log.info(`[RssEpisode][AI] Detected extra video for failedEpisode[${row.id}]: ${simpleFileName}`);
                if (autoIgnoreExtra) {
                    await ignoreFailedEpisode(row.id).catch(err => {
                        __log.warn(`[RssEpisode][AI] Auto-ignore failedEpisode[${row.id}] failed:`, err?.message ?? err);
                    });
                }
            } else if (aiResult.category === 'episode' && aiResult.episode) {
                await rssEpisodeRep.updateFailedAiResult(row.id, aiResult.episode, EPISODE_FAILED_AI_STATUS.RESOLVED);
                resolved++;
                __log.info(`[RssEpisode][AI] Suggested episode=${aiResult.episode} for failedEpisode[${row.id}]: ${simpleFileName}`);

                if (autoRetryFailed) {
                    const exists = await rssEpisodeRep.selectExistsBySubsIdAndEpisode(row.rssSubsId, aiResult.episode);
                    if (!exists) {
                        await rssEpisodeRep.updateFailedEpisodeById({
                            id: row.id,
                            episode: aiResult.episode,
                            link: null,
                            rootPath: row.rootPath,
                            fileName: row.fileName
                        });
                        await retryFailedEpisode(row.id).catch(err => {
                            __log.warn(`[RssEpisode][AI] Auto-retry failedEpisode[${row.id}] failed:`, err?.message ?? err);
                        });
                        existingEpisodes.unshift(aiResult.episode);
                    } else {
                        __log.warn(`[RssEpisode][AI] Skip auto-retry failedEpisode[${row.id}]: episode[${aiResult.episode}] already exists.`);
                    }
                }
            } else {
                await rssEpisodeRep.updateFailedAiResult(row.id, null, EPISODE_FAILED_AI_STATUS.UNRESOLVABLE);
                unresolvable++;
                __log.debug(`[RssEpisode][AI] Marked failedEpisode[${row.id}] as unresolvable: ${simpleFileName}`);
            }
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') {
                __log.warn('[RssEpisode][AI] Failed episode backfill interrupted during model request.');
                break;
            }
            // 超时或服务不可达时不标记 UNRESOLVABLE，留待下轮重试
            skipped++;
            __log.warn(`[RssEpisode][AI] Backfill failedEpisode[${row.id}] skipped due to error:`, err?.message ?? err);
        }
    }

    __log.info(`[RssEpisode][AI] Failed episode backfill complete. Processed: ${processed}, Resolved: ${resolved}, Extra/Ignored: ${ignored}, Unresolvable: ${unresolvable}, Skipped: ${skipped}.`);
    return { processed, resolved, ignored, unresolvable, skipped };
}