import { NEED_AUTH_CLIENT } from "#constants/authorizationConst.js";
import {
    clearMediaProgress,
    deleteMediaProgress,
    getMediaProgress,
    getRecentMediaProgressList,
    saveMediaProgress
} from "#modules/progress/progressStore.js";
import videosRep from "../repository/videosRep.js";
import videoMinioRep from "../repository/videoMinioRep.js";
import { MEDIA_MINIO_STATUS, MEDIA_VIDEO_MINIO_TYPE } from "../constants/mediaConst.js";

const MAX_TRACKED_SOURCES_PER_VIDEO = 50;

/**
 * 按表/里双主题隔离生成 ProgressStore 平台命名空间
 * @param {boolean} isInside - 是否内部私密分类 (Maple=true, Indigo=false)
 * @returns {string}
 */
export function resolveMediaProgressPlatform(isInside) {
    return isInside ? `${NEED_AUTH_CLIENT.MEDIA}:inside` : NEED_AUTH_CLIENT.MEDIA;
}

/**
 * 裁剪单视频记录的分 P 进度字典，保留最近更新的 N 个分 P
 * @param {Record<string, { currentTime: number, duration: number, updatedAt: number }>} sourcesMap
 * @returns {Record<string, { currentTime: number, duration: number, updatedAt: number }>}
 */
function trimSourcesMap(sourcesMap) {
    const entries = Object.entries(sourcesMap || {});
    if (entries.length <= MAX_TRACKED_SOURCES_PER_VIDEO) {
        return sourcesMap;
    }
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    return Object.fromEntries(entries.slice(0, MAX_TRACKED_SOURCES_PER_VIDEO));
}

/**
 * 保存/合并当前用户在指定视频与分 P 下的播放进度
 * @param {Object} userInfo - 用户信息 (需包含 id)
 * @param {boolean} isInside - 是否内部私密主题
 * @param {Object} payload - 进度载荷
 * @param {number|string} payload.videoId - 视频 ID
 * @param {number|string} payload.sourceId - 视频源 (video_minio) ID
 * @param {number} payload.currentTime - 当前播放时间 (秒)
 * @param {number} [payload.duration=0] - 视频源总时长 (秒)
 * @returns {Promise<boolean>}
 */
export async function saveMediaVideoProgress(userInfo, isInside, payload = {}) {
    const { videoId, sourceId, currentTime, duration = 0 } = payload || {};
    if (!userInfo?.id || __isAnyBlank(videoId, sourceId)) return false;

    const platform = resolveMediaProgressPlatform(isInside);
    const userId = userInfo.id;
    const safeDuration = Math.max(0, Number(duration) || 0);
    const rawCurrent = Math.max(0, Number(currentTime) || 0);
    const safeCurrent = safeDuration > 0 ? Math.min(rawCurrent, safeDuration) : rawCurrent;
    const now = Date.now();

    const prev = await getMediaProgress(platform, userId, videoId);
    const prevSources = (prev?.extra?.sources && typeof prev.extra.sources === 'object' && !Array.isArray(prev.extra.sources))
        ? { ...prev.extra.sources }
        : {};

    const sourceKey = String(sourceId);
    prevSources[sourceKey] = {
        currentTime: Number(safeCurrent.toFixed(2)),
        duration: Number(safeDuration.toFixed(2)),
        updatedAt: now
    };

    const trimmedSources = trimSourcesMap(prevSources);
    const numericSourceId = Number(sourceId);

    return saveMediaProgress({
        platform,
        userId,
        videoId,
        currentTime: safeCurrent,
        duration: safeDuration,
        extra: {
            sourceId: Number.isFinite(numericSourceId) ? numericSourceId : sourceId,
            sources: trimmedSources
        }
    });
}

/**
 * 获取当前用户在指定视频下的云端播放进度（含最后观看分 P 与各分 P 字典）
 * @param {Object} userInfo - 用户信息
 * @param {boolean} isInside - 是否内部私密主题
 * @param {number|string} videoId - 视频 ID
 * @returns {Promise<import('#types/progressTypes.d.ts').MediaProgressPayload|null>}
 */
export async function getMediaVideoProgress(userInfo, isInside, videoId) {
    if (!userInfo?.id || __isBlank(videoId)) return null;
    const platform = resolveMediaProgressPlatform(isInside);
    return getMediaProgress(platform, userInfo.id, videoId);
}

/**
 * 分页查询当前用户在当前主题下的媒体播放历史列表（自动过滤并异步清理已删除视频）
 * @param {Object} userInfo - 用户信息
 * @param {boolean} isInside - 是否内部私密主题
 * @param {number} [pageNum=1] - 页码
 * @param {number} [pageSize=20] - 每页条数
 * @returns {Promise<{ total: number, pageNum: number, pageSize: number, record: Array<any> }>}
 */
export async function getUserMediaPlayHistory(userInfo, isInside, pageNum = 1, pageSize = 20) {
    const safePageNum = Math.max(1, Number.parseInt(pageNum, 10) || 1);
    const safePageSize = Math.min(120, Math.max(1, Number.parseInt(pageSize, 10) || 20));
    if (!userInfo?.id) {
        return { total: 0, pageNum: safePageNum, pageSize: safePageSize, record: [] };
    }

    const platform = resolveMediaProgressPlatform(isInside);
    const userId = userInfo.id;
    const result = await getRecentMediaProgressList(platform, userId, safePageNum, safePageSize);
    const list = result?.list || [];

    if (list.length === 0) {
        return {
            total: result?.total || 0,
            pageNum: result?.pageNum || safePageNum,
            pageSize: result?.pageSize || safePageSize,
            record: []
        };
    }

    const videoIds = list
        .map(item => Number(item.videoId))
        .filter(id => Number.isFinite(id) && id > 0);

    const { data: videosData } = await videosRep.selectForPlayHistory(videoIds, isInside);
    const videoMap = new Map((videosData || []).map(v => [v.id, v]));

    const isValidVideoSource = (sourceInfo, videoId) => Boolean(
        sourceInfo
        && sourceInfo.videoId === videoId
        && sourceInfo.type === MEDIA_VIDEO_MINIO_TYPE.SOURCE
        && sourceInfo.status === MEDIA_MINIO_STATUS.COMPLETE
    );

    const allSourceIdSet = new Set();
    for (const item of list) {
        if (!videoMap.has(Number(item.videoId))) continue;
        const primarySid = Number(item.extra?.sourceId);
        if (Number.isFinite(primarySid) && primarySid > 0) {
            allSourceIdSet.add(primarySid);
        }
        const sourcesMap = item.extra?.sources;
        if (sourcesMap && typeof sourcesMap === 'object') {
            for (const sid of Object.keys(sourcesMap)) {
                const numSid = Number(sid);
                if (Number.isFinite(numSid) && numSid > 0) {
                    allSourceIdSet.add(numSid);
                }
            }
        }
    }
    const { data: sourcesData } = await videoMinioRep.selectByMinioIds(Array.from(allSourceIdSet));
    const sourceMap = new Map((sourcesData || []).map(s => [s.id, s]));

    const record = [];
    const missingVideoIds = [];
    let skippedNoSourceCount = 0;

    for (const item of list) {
        const vid = Number(item.videoId);
        const video = videoMap.get(vid);
        if (!video) {
            missingVideoIds.push(String(item.videoId));
            continue;
        }
        if ((video.sourceCount ?? 0) <= 0) {
            skippedNoSourceCount++;
            continue;
        }

        const rawSourceId = item.extra?.sourceId;
        const primarySourceId = Number.isFinite(Number(rawSourceId)) ? Number(rawSourceId) : null;
        const primarySourceInfo = primarySourceId ? sourceMap.get(primarySourceId) : null;

        let activeSourceId = primarySourceId;
        let activeSourceTitle = '';
        let sourceValid = false;
        let activeCurrentTime = item.currentTime ?? 0;
        let activeDuration = item.duration ?? 0;
        let activePercentage = item.percentage ?? 0;
        let activeFinished = Boolean(item.isFinished);

        if (isValidVideoSource(primarySourceInfo, video.id)) {
            sourceValid = true;
            activeSourceTitle = primarySourceInfo.title || '';
        } else {
            // 上次观看分 P 已失效时，回退至 extra.sources 中仍有效的最近分 P
            const sourcesMap = item.extra?.sources;
            const fallbackEntry = (sourcesMap && typeof sourcesMap === 'object')
                ? Object.entries(sourcesMap)
                    .map(([sid, entry]) => ({ sid: Number(sid), entry, info: sourceMap.get(Number(sid)) }))
                    .filter(x => isValidVideoSource(x.info, video.id))
                    .sort((a, b) => (b.entry?.updatedAt || 0) - (a.entry?.updatedAt || 0))[0]
                : null;

            if (fallbackEntry) {
                sourceValid = true;
                activeSourceId = fallbackEntry.sid;
                activeSourceTitle = fallbackEntry.info.title || '';
                activeCurrentTime = Number(fallbackEntry.entry?.currentTime) || 0;
                activeDuration = Number(fallbackEntry.entry?.duration) || 0;
                activePercentage = activeDuration > 0
                    ? Number((Math.min(activeCurrentTime, activeDuration) / activeDuration).toFixed(4))
                    : 0;
                activeFinished = activeDuration > 0 && activePercentage >= 0.95;
            } else {
                activeSourceId = null;
                activeSourceTitle = '';
                activeCurrentTime = 0;
                activeDuration = 0;
                activePercentage = 0;
                activeFinished = false;
            }
        }

        record.push({
            id: video.id,
            videoId: video.id,
            title: video.title,
            categoryId: video.categoryId,
            category: video.category,
            authorId: video.authorId,
            author: video.author,
            cover: video.cover,
            uploadTime: video.uploadTime,
            status: video.status,
            sourceCount: video.sourceCount ?? 0,
            sourceId: activeSourceId,
            sourceTitle: activeSourceTitle,
            sourceValid,
            currentTime: activeCurrentTime,
            duration: activeDuration,
            percentage: activePercentage,
            isFinished: activeFinished,
            updatedAt: item.updatedAt ?? null
        });
    }

    if (missingVideoIds.length > 0) {
        deleteMediaProgress(platform, userId, missingVideoIds).catch(err => {
            __log.warn(`[Media Progress] Failed to cleanup deleted video history [${missingVideoIds.join(',')}]:`, err?.message || err);
        });
    }

    const total = Math.max(record.length, (result?.total || 0) - missingVideoIds.length - skippedNoSourceCount);
    return {
        total,
        pageNum: result?.pageNum || safePageNum,
        pageSize: result?.pageSize || safePageSize,
        record
    };
}

/**
 * 删除当前用户在当前主题下的单条或批量视频播放历史
 * @param {Object} userInfo - 用户信息
 * @param {boolean} isInside - 是否内部私密主题
 * @param {number|string|Array<number|string>} videoId - 视频 ID 或 ID 数组
 * @returns {Promise<boolean>}
 */
export async function deleteMediaVideoProgress(userInfo, isInside, videoId) {
    if (!userInfo?.id || videoId === undefined || videoId === null) return false;
    if (Array.isArray(videoId) && videoId.length === 0) return false;
    const platform = resolveMediaProgressPlatform(isInside);
    return deleteMediaProgress(platform, userInfo.id, videoId);
}

/**
 * 清空当前用户在当前主题下的全部播放历史
 * @param {Object} userInfo - 用户信息
 * @param {boolean} isInside - 是否内部私密主题
 * @returns {Promise<boolean>}
 */
export async function clearMediaVideoProgress(userInfo, isInside) {
    if (!userInfo?.id) return false;
    const platform = resolveMediaProgressPlatform(isInside);
    return clearMediaProgress(platform, userInfo.id);
}
