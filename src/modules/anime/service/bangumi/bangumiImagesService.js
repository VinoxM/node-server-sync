import { pushNotification } from "#api/sockets/notification.js";
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from "#modules/notification/constants/notificationConst.js";
import { getMinioClient } from "#core/instance/minioClient.js";
import { downloadFileToMinio } from "#modules/ssh/sshExecutorService.js";
import { BANGUMI_IMAGES_STATUS, SUBJECT_MINIO_BUCKET } from "#modules/anime/constants/subjectConstant.js";
import bangumiImagesRep from "#modules/anime/repository/bangumiImagesRep.js";
import path from 'path';

/**
 * 生成声优头像相对存储路径
 * @param {number|string} actorId - 声优 ID
 * @returns {string}
 */
export function generateActorImageLink(actorId) {
    return `/actor/${actorId}`;
}

/**
 * 生成角色立绘相对存储路径
 * @param {number|string} subjectId - 番剧 ID
 * @param {number|string} characterId - 角色 ID
 * @returns {string}
 */
export function generateCharacterImageLink(subjectId, characterId) {
    return `/subject/${subjectId}/character/${characterId}`;
}

/**
 * 生成番剧封面图相对存储路径
 * @param {number|string} subjectId - 番剧 ID
 * @returns {string}
 */
export function generateSubjectCoverLink(subjectId) {
    return `/subject/${subjectId}/cover`;
}

/**
 * 尝试从图片 URL 中解析扩展名（默认 .jpg）
 * @param {string} image - 图片 URL
 * @returns {string} 文件扩展名
 */
function tryImageType(image) {
    try {
        return path.extname(new URL(image).pathname);
    } catch {
        return '.jpg';
    }
}

/**
 * 批量注册待持久化到 MinIO 的图片链接
 * @param {Array<import('#types/animeTypes.d.ts').CleanedSubjectImage>} images - 图片原始 URL 与相对链接列表
 * @returns {Promise<ExecResult|{ rows: number }>}
 */
export async function putImageStorageLinkBatch(images) {
    const dataList = images.map(({ image, link }) => ({
        link,
        minioLink: generateImageBucketLink(image, link),
        originUrl: image
    }));
    if (dataList.length > 0) {
        return bangumiImagesRep.upsertBatch(dataList);
    }
    return { rows: 0 };
}

/**
 * 生成图片在 MinIO 上的存储对象完整路径
 * @param {string} image - 原始网络图片 URL
 * @param {string} link - 相对存储路径
 * @returns {string} MinIO 目标路径
 */
function generateImageBucketLink(image, link) {
    return '/' + SUBJECT_MINIO_BUCKET + link + tryImageType(image);
}

/**
 * 注册单条图片待同步链接
 * @param {string} image - 原始网络图片 URL
 * @param {string} link - 相对存储路径
 * @returns {Promise<string>} 相对路径
 */
export async function putImageStorageLink(image, link) {
    if (__isAnyBlank(image, link)) return image;
    const bucketLink = generateImageBucketLink(image, link);
    await bangumiImagesRep.upsertBatch([{ link, minioLink: bucketLink, originUrl: image }]);
    return link;
}

const PUSH_IMAGE_SCHEDULE_LIMIT = 500;

/**
 * 定时任务：扫描待同步 (PREPARED) 的 Bangumi 图片并下载转存至 MinIO
 * @param {AbortSignal} [jobSignal] - 中断信号
 * @returns {Promise<void>}
 */
export async function pushImageToStorageSchedule(jobSignal) {
    const { rows, data } = await bangumiImagesRep.selectPreparedImagesWithLimit(PUSH_IMAGE_SCHEDULE_LIMIT);
    if (rows === 0) return;
    __log.info(`[Bangumi Images] Found need to synchronize images:`, rows);
    const completeIds = new Set();
    const failedIds = new Set();
    for (const { id, originUrl, minioLink } of data) {
        if (jobSignal?.aborted) {
            __log.warn('[Bangumi Images] Image sync received abort signal, breaking loop gracefully.');
            break;
        }
        const pending = await bangumiImagesRep.updatePreparedImagePending(id);
        if (pending.rows === 0) continue;
        const pushResult = await pushImageToStorage(originUrl, minioLink);
        pushResult ? completeIds.add(id) : failedIds.add(id);
    }
    if (completeIds.size > 0) {
        await bangumiImagesRep.updateImageStatusBatch(Array.from(completeIds), BANGUMI_IMAGES_STATUS.COMPLETE, null, true, true);
    }
    if (failedIds.size > 0) {
        await bangumiImagesRep.updateImageStatusBatch(Array.from(failedIds), BANGUMI_IMAGES_STATUS.PREPARED);
    }
    __log.info(`[Bangumi Images] Push image to storage success. Founded: ${rows}, Complete: ${completeIds.size}, Failed: ${failedIds.size}`);
    if (completeIds.size > 0 || failedIds.size > 0) {
        const level = failedIds.size === 0
            ? NOTIFICATION_LEVEL.SUCCESS
            : (completeIds.size === 0 ? NOTIFICATION_LEVEL.ERROR : NOTIFICATION_LEVEL.WARN);
        const title = failedIds.size > 0 && completeIds.size === 0
            ? 'Bangumi 番剧封面同步全部失败'
            : 'Bangumi 番剧封面同步完成';
        pushNotification({
            event: NOTIFICATION_EVENT.BANGUMI_IMAGE,
            title,
            message: `同步完成：成功 ${completeIds.size} 张，失败 ${failedIds.size} 张，共计 ${rows} 张`,
            extra: {
                action: 'sync-complete',
                level,
                stage: 'minio-sync',
                complete: completeIds.size,
                failed: failedIds.size,
                total: rows,
                ...(failedIds.size > 0 ? {
                    errorCode: 'BANGUMI_IMAGE_SYNC_FAILED',
                    failedIdsSample: Array.from(failedIds).slice(0, 10)
                } : {})
            }
        }, 'BangumiImagesService');
    }
}

/**
 * 执行将单张网络图片下载并写入 MinIO
 * @param {string} image - 原始网络图片 URL
 * @param {string} minioLink - MinIO 目标对象路径
 * @returns {Promise<boolean>} 是否转存成功
 */
async function pushImageToStorage(image, minioLink) {
    const client = getMinioClient();
    if (!client.ready()) return false;
    const suitableMinioLink = client.generateSuitableMinioLink(minioLink);
    if (__isBlank(suitableMinioLink)) return false;
    try {
        await client.deleteObject(minioLink);
    } catch (err) {
        __log.error(`[Bangumi Images] Delete minio object stat failed. MinioLink: ${suitableMinioLink}, Cause:`, err.message || err);
    }
    const code = await downloadFileToMinio(image, suitableMinioLink, { useProxy: true });
    return code === 0;
}

/**
 * 通用内部方法：从 MinIO 读取图片并以流式输出给 HTTP 响应
 * @param {string} link - 相对图片链接
 * @param {ApiResponse} res - HTTP 响应对象
 * @returns {Promise<void>}
 */
async function getBangumiImages(link, res) {
    const result = await bangumiImagesRep.selectByLink(link);
    result || __throwMessage('Not found.', -404, 404);
    const client = getMinioClient();
    client.ready() || __throwMessage('Not found.', -404, 404);
    const minioLink = result.minioLink;
    try {
        const stat = await client.getObjectStat(minioLink);
        res.setHeader('Content-Type', stat.metaData['content-type'] || 'image/jpeg');
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Cache-Control', 'public, max-age=2592000');
        const dataStream = await client.getObject(minioLink);
        dataStream.pipe(res);
        dataStream.on('error', (err) => {
            __log.error(`[Bangumi Image] Read minio object stream failed. Cause:`, err.message || err);
            if (!res.headersSent) {
                res.status(500).send('Server error.');
            }
        });
        res.__customPiped = true;
    } catch (err) {
        if (err.code === 'NotFound' || err.statusCode === 404) {
            __throwMessage('Not found.', -404, 404);
        }
        __log.error(`[Bangumi Image] Get minio object failed. Cause:`, err.message || err);
        __throwMessage('Not found.', -404, 404);
    }
}

/**
 * 流式响应声优头像图片
 * @param {number|string} actorId - 声优 ID
 * @param {ApiResponse} res - HTTP 响应流
 * @returns {Promise<void>}
 */
export async function getActorImage(actorId, res) {
    const link = generateActorImageLink(actorId);
    await getBangumiImages(link, res);
}

/**
 * 流式响应番剧封面图片
 * @param {number|string} subjectId - 番剧 ID
 * @param {ApiResponse} res - HTTP 响应流
 * @returns {Promise<void>}
 */
export async function getSubjectCover(subjectId, res) {
    const link = generateSubjectCoverLink(subjectId);
    await getBangumiImages(link, res);
}

/**
 * 流式响应番剧角色立绘图片
 * @param {number|string} subjectId - 番剧 ID
 * @param {number|string} characterId - 角色 ID
 * @param {ApiResponse} res - HTTP 响应流
 * @returns {Promise<void>}
 */
export async function getSubjectCharacterImage(subjectId, characterId, res) {
    const link = generateCharacterImageLink(subjectId, characterId);
    await getBangumiImages(link, res);
}