import { generateUUID } from '#utils/cryptoUtil.js';
import authorsRep from "../repository/authorsRep.js";
import categoriesRep from "../repository/categoriesRep.js";
import tagsRep from "../repository/tagsRep.js";
import videosRep from "../repository/videosRep.js";
import videoTagMapRep from "../repository/videoTagMapRep.js";
import videoMinioRep from "../repository/videoMinioRep.js";
import { MEDIA_VIDEO_MINIO_TYPE, MEDIA_VIDEO_STATUS } from "../constants/mediaConst.js";
import { checkVideoFilterRulesByCategoryId } from "./mediaFilterService.js";
import { deleteVideoMinio, resolveStorageUriWithCreate, updateVideoStatusByVideoMinioStatus } from './mediaMinioService.js';
import { executeAsyncTaskChain } from '#core/infra/asyncSequence.js';
import { getDeleteAuthorSafely, getMediaUploadTimeoutOption } from './mediaOptionsService.js';
import favoritesRep from '../repository/favoritesRep.js';
import { Tracer } from '#core/infra/tracer.js';
import { addPlaylistVideoByTitle, removePlaylistByVideoId } from './mediaPlaylistService.js';

const VIDEO_TAG_OPERATOR = ['UPDATE', 'ADD', 'REMOVE'];

/**
 * 校验分类是否存在且其私密属性与入参匹配
 * @param {number} categoryId - 分类 ID
 * @param {number} isInside - 是否内部私密分类 (MEDIA_CATEGORY_TYPE)
 */
export async function checkCategoryExistsByInside(categoryId, isInside) {
    const category = await categoriesRep.selectOneById(categoryId);
    if (!category || category.type !== isInside) {
        __throwMessage(`Invalid category.`);
    }
}

/**
 * 分页复合检索视频列表
 * @param {import('#types/mediaTypes.d.ts').MediaSearchOptions} body - 检索条件
 * @param {boolean} isInside - 是否内部私密分类
 * @param {number} [userId] - 当前用户 ID
 * @returns {Promise<{ record: any[], total: number, pageNum: number, pageSize: number }>}
 */
export async function searchVideos(body, isInside, userId) {
    const {
        title,
        category: categoryId,
        author: authorId,
        pageNum = 1, pageSize = 20,
        tags = [],
        status,
        needTotalSize,
        orderBy = {}
    } = body;
    const videoStatus = __isNotBlank(status) && typeof status !== 'boolean' && Object.values(MEDIA_VIDEO_STATUS).includes(Number(status))
        ? Number(status)
        : undefined;
    const rawTagList = Array.isArray(tags) ? tags : (__isNotBlank(tags) ? [tags] : []);
    const uniqueTagNames = Array.from(new Set(rawTagList.filter(t => __isNotBlank(t))));
    let tagIds = [];
    if (uniqueTagNames.length > 0) {
        tagIds = await tagsRep.selectIdsByNames(uniqueTagNames);
        if (tagIds.length < uniqueTagNames.length) {
            return { record: [], total: 0, pageNum, pageSize };
        }
    }
    if (Number(pageNum) === 1 && Number(pageSize) > 0) {
        const record = await videosRep.selectForSearch(isInside, title, categoryId, authorId, tagIds, videoStatus, pageNum, pageSize, needTotalSize, userId, orderBy).then(({ data }) => data);
        const total = record.length < Number(pageSize)
            ? record.length
            : await videosRep.countForSearch(isInside, title, categoryId, authorId, tagIds, videoStatus);
        return { record, total, pageNum, pageSize };
    }
    const [record, total] = await Promise.all([
        videosRep.selectForSearch(isInside, title, categoryId, authorId, tagIds, videoStatus, pageNum, pageSize, needTotalSize, userId, orderBy).then(({ data }) => data),
        videosRep.countForSearch(isInside, title, categoryId, authorId, tagIds, videoStatus)
    ]);
    return { record, total, pageNum, pageSize };
}

/**
 * 快速检查某个视频是否满足入库规则且库内不存在重复记录
 * @param {Object} param0 - 校验载荷
 * @param {string} param0.category - 分类名称
 * @param {string} param0.author - 创作者名称
 * @param {string|null} [param0.uniqueId=null] - 视频唯一标识
 * @returns {Promise<{ canAdd: boolean }>}
 */
export async function checkVideoCanAdd({ category, author, uniqueId = null }) {
    const categoryExists = await categoriesRep.selectOneByName(category);
    if (!categoryExists) return { canAdd: false };
    const categoryId = categoryExists.id;
    const toSave = await checkVideoFilterRulesByCategoryId(categoryId, author, uniqueId ?? undefined);
    if (!toSave) return { canAdd: false };
    const authorExists = await authorsRep.selectOneByName(author, categoryId);
    if (!authorExists) return { canAdd: true };
    const videoExists = await videosRep.selectForExists(categoryId, authorExists.id, uniqueId ?? undefined);
    return { canAdd: !videoExists };
}

/**
 * 创建完整视频记录并自动触发封面/视频源/弹幕的异步解析上传任务
 * @param {import('#types/mediaTypes.d.ts').MediaCreateOptions} videoObj - 视频创建参数
 * @param {boolean} [executeAsync=true] - 是否异步执行资源解析任务链
 * @param {{ skipValidate?: boolean }} [options] - 可选控制项；skipValidate=true 时跳过已由调用方完成的过滤规则校验（调用方需自行保证已通过 checkVideoCanAdd / checkVideoFilterRules）
 * @returns {Promise<{ id: number }>}
 */
export async function createVideo(videoObj, executeAsync = true, options = {}) {
    const { skipValidate = false } = options;
    const { title, author, category, uploadTime, playlistTitle } = videoObj;
    // validate category
    const categoryExists = await categoriesRep.selectOneByName(category);
    categoryExists || __throwMessage('Category not exists.');
    const categoryId = categoryExists.id;
    const uuid = generateUUID();
    let uniqueId = videoObj.uniqueId || uuid;
    if (!skipValidate) {
        const toSave = await checkVideoFilterRulesByCategoryId(categoryId, author, uniqueId);
        // cannot to save
        toSave || __throwMessage('Video filter rules denied.');
    }
    // handle author
    const authorId = await addAuthor(author, categoryId);
    // handle tags
    const tagIds = await handleTags(videoObj.tags);
    const videoExists = await videosRep.selectForExists(categoryId, authorId, uniqueId);
    videoExists && __throwMessage('Video exists.');
    // save video
    const { lastId: videoId } = await videosRep.insertOne({ uniqueId, title, authorId, categoryId, uploadTime, status: MEDIA_VIDEO_STATUS.ANALYZING });
    // save video tags mapping
    await videoTagMapRep.insertTags(videoId, tagIds);

    const tasks = [];
    // resolve video cover（单源异常已在 resolveStorageUriWithCreate 内回退 FAILED 并排期重试，不阻断其余资源与状态刷新）
    const coverTask = await safeResolveStorageUriWithCreate(videoObj.cover, videoId, category, author, uuid, MEDIA_VIDEO_MINIO_TYPE.COVER);
    coverTask !== null && tasks.push(coverTask);
    // resolve video sources
    const sourceTasks = await resolveMultiStorage(videoObj.source, videoId, category, author, MEDIA_VIDEO_MINIO_TYPE.SOURCE);
    tasks.push(...sourceTasks);
    // resolve video barrages
    const barrageTasks = await resolveMultiStorage(videoObj.barrage, videoId, category, author, MEDIA_VIDEO_MINIO_TYPE.BARRAGE);
    tasks.push(...barrageTasks);

    if (tasks.length === 0) {
        // update video status
        await updateVideoStatusByVideoMinioStatus(videoId);
    } else {
        tasks.push(async () => updateVideoStatusByVideoMinioStatus(videoId));
        if (executeAsync) {
            // execute async task chain
            const uploadTimeout = await getMediaUploadTimeoutOption();
            await executeAsyncTaskChain(tasks, uploadTimeout);
        } else {
            for (const task of tasks) {
                await task();
            }
        }
    }
    if (__isNotBlank(playlistTitle)) {
        try {
            await addPlaylistVideoByTitle(videoId, playlistTitle);
        } catch (ex) {
            __log.warn(`Add video to playlist failed. Cause: `, ex.message ?? ex);
        }
    }
    return { id: videoId };
}

async function safeResolveStorageUriWithCreate(uri, videoId, category, author, uuid, type, sort, title) {
    try {
        return await resolveStorageUriWithCreate(uri, videoId, category, author, uuid, type, sort, title);
    } catch (err) {
        __log.warn(`[${videoId}] Isolated failure while resolving media storage (type=${type}, uri=${uri}): ${err?.msg || err?.message || err}`);
        return null;
    }
}

async function resolveMultiStorage(sourceValue, videoId, category, author, type) {
    const tasks = [];
    const sources = [];
    if (sourceValue && Array.isArray(sourceValue)) {
        sources.push(...sourceValue);
    } else if (__isNotBlank(sourceValue)) {
        sources.push(sourceValue);
    }
    if (sources.length > 0) {
        for (let i = 0; i < sources.length; i++) {
            const source = sources[i];
            const isSourceStr = typeof source === 'string';
            const sourceUrl = isSourceStr ? source : source.url;
            const sourceTitle = isSourceStr ? null : source.title;
            const sourceTask = await safeResolveStorageUriWithCreate(sourceUrl, videoId, category, author, generateUUID(), type, i, sourceTitle ?? undefined);
            sourceTask !== null && tasks.push(sourceTask);
        }
    }
    return tasks;
}

/**
 * 修改视频标题
 * @param {number} id - 视频 ID
 * @param {string} title - 新标题
 * @returns {Promise<void>}
 */
export async function updateVideoTitle(id, title) {
    const video = await videosRep.selectOne(id, true);
    video || __throwMessage('Video not found');
    await videosRep.updateVideoTitle(id, title);
}

/**
 * 更新视频标签（支持全量覆写 UPDATE、增量追加 ADD、指定移除 REMOVE）
 * @param {number} videoId - 视频 ID
 * @param {string[]} tags - 标签名称列表
 * @param {string} operator - 操作类型 ('UPDATE', 'ADD', 'REMOVE')
 * @returns {Promise<void>}
 */
export async function updateVideoTags(videoId, tags, operator) {
    VIDEO_TAG_OPERATOR.includes(operator) || __throwMessage('Invalid operator.');
    const video = await videosRep.selectOne(videoId, true);
    video || __throwMessage('Video not found');
    const tagIds = await handleTags(tags);
    switch (operator) {
        case 'UPDATE':
            await videoTagMapRep.deleteTags(videoId);
            await videoTagMapRep.insertTags(videoId, tagIds);
            break;
        case 'ADD':
            await videoTagMapRep.insertTags(videoId, tagIds);
            break;
        case 'REMOVE':
            await videoTagMapRep.deleteTagsWithId(videoId, tagIds);
            break;
    }
}

const CAN_DELETE_VIDEO_STATUS = [
    MEDIA_VIDEO_STATUS.PREPARED,
    MEDIA_VIDEO_STATUS.COMPLETE,
    MEDIA_VIDEO_STATUS.REMOVED
];

/**
 * 级联删除视频记录（清理关联 MinIO 资源、标签映射、用户收藏与播单关系）
 * @param {number} videoId - 视频 ID
 * @returns {Promise<void>}
 */
export async function removeVideo(videoId) {
    const video = await videosRep.selectOne(videoId);
    video || __throwMessage('Video not found.');
    CAN_DELETE_VIDEO_STATUS.includes(video.status) || __throwMessage('Cannot remove video.');
    const minioExists = await videoMinioRep.selectUploadingMinioExistsByVideoId(videoId);
    minioExists && __throwMessage('Cannot remove video, cause uploading storage exists in this video.');
    await videosRep.updateVideoRemoved(videoId);
    const minioList = await videoMinioRep.selectByVideoId(videoId).then(({ data }) => data);
    for (const { id } of minioList) {
        await deleteVideoMinio(id, true);
    }
    await videosRep.deleteOne(videoId);
    await videoTagMapRep.deleteTags(videoId);
    await favoritesRep.deleteByVideoId(videoId);
    await removePlaylistByVideoId(videoId);
}

/**
 * 批量删除视频
 * @param {number[]} videoIds - 视频 ID 列表
 * @returns {Promise<void>}
 */
export async function removeVideoBatch(videoIds) {
    for (const videoId of videoIds) {
        try {
            await removeVideo(videoId);
        } catch (error) {
            if (__isError(error)) {
                __log.error(`[Remove Video Batch] Remove video[${videoId}] failed.`, error);
            }
            const msg = error?.msg || 'Remove video failed.';
            Tracer.tryStreamMessage(`Video[${videoId}]: ${msg}`, 'message:error');
        }
    }
}

/**
 * 添加分类（若已存在同名分类则直接返回其 ID）
 * @param {string} category - 分类名称
 * @param {number} inside - 是否私密分类 (0 或 1)
 * @returns {Promise<number>} 分类 ID
 */
export async function addCategory(category, inside) {
    const exists = await categoriesRep.selectOneByName(category);
    if (exists) {
        return exists.id;
    }
    const { lastId } = await categoriesRep.insertOne(category, inside);
    return lastId;
}

/**
 * 删除指定分类（需保证其下无视频、无创作者且无策略规则）
 * @param {number} categoryId - 分类 ID
 * @returns {Promise<void>}
 */
export async function deleteCategory(categoryId) {
    const exists = await categoriesRep.selectOneById(categoryId);
    if (!exists) return;
    const videosExists = await categoriesRep.selectVideosExistsByCategoryId(categoryId);
    videosExists && __throwMessage('Cannot delete category, cause videos exists in this category.');
    const authorExists = await categoriesRep.selectAuthorsExistsByCategoryId(categoryId);
    authorExists && __throwMessage('Cannot delete category, cause authors exists in this category.');
    const policyExists = await categoriesRep.selectFilterRulesExistsByCategoryId(categoryId);
    policyExists && __throwMessage('Cannot delete category, cause policy exists in this category.');
    await categoriesRep.deleteOne(categoryId);
}

/**
 * 添加创作者（已存在则直接返回主键 ID）
 * @param {string} author - 创作者名称
 * @param {number} categoryId - 所属分类 ID
 * @returns {Promise<number>} 创作者 ID
 */
export async function addAuthor(author, categoryId) {
    const { rows, lastId } = await authorsRep.insertOne(author, categoryId);
    if (rows === 0) {
        const exists = await authorsRep.selectOneByName(author, categoryId);
        return exists ? exists.id : (await authorsRep.insertOne(author, categoryId)).lastId;
    }
    return lastId;
}

/**
 * 删除创作者（支持安全删除模式判断，非安全模式下将级联删除名下全部视频）
 * @param {number} authorId - 创作者 ID
 * @returns {Promise<void>}
 */
export async function deleteAuthor(authorId) {
    const safely = await getDeleteAuthorSafely();
    if (safely) {
        const videosExists = await authorsRep.selectVideosExistsByAuthorId(authorId);
        videosExists && __throwMessage('Cannot delete author, cause videos exists in this author.');
    } else {
        const videoIds = await videosRep.selectAllByAuthor(authorId).then(res => (res.data || []).map(d => d.id));
        await removeVideoBatch(videoIds);
    }
    await authorsRep.deleteOne(authorId);
    await favoritesRep.deleteByAuthorId(authorId);
}

/**
 * 清理没有任何视频关联的孤儿创作者及收藏（不传 categoryId 时清理全部分类）
 * @param {number|null} [categoryId=null] - 可选的分类 ID
 * @returns {Promise<number>} 清理的空创作者数量
 */
export async function cleanEmptyAuthor(categoryId = null) {
    let cleanedCount = 0;
    await __sqliteDB.getTransactionDB(async db => {
        const authorIds = await authorsRep.selectEmptyVideoAuthors(categoryId, db).then(res => res.data);
        if (__isNotEmptyArray(authorIds)) {
            for (const { id: authorId } of authorIds) {
                const res = await authorsRep.deleteOne(authorId, db);
                await favoritesRep.deleteByAuthorId(authorId, db);
                if (res?.rows > 0) {
                    cleanedCount++;
                }
            }
        }
    }, e => { throw e; }, 'media');
    const scopeText = categoryId !== undefined && categoryId !== null && categoryId !== ''
        ? ` (categoryId=${categoryId})`
        : ' (all categories)';
    __log.info(`[Media Author] Cleaned emptyAuthors=${cleanedCount}${scopeText}`);
    return cleanedCount;
}

/**
 * 清理脏视频标签映射及全库无任何视频引用的孤儿标签
 * @returns {Promise<{ dirtyMappings: number, unusedTags: number }>}
 */
export async function cleanUnusedTags() {
    const deletedVideoIds = await videoTagMapRep.deleteDirtyVideoTagMapping();
    const { rows } = await tagsRep.deleteUnusedTags();
    const dirtyMappings = deletedVideoIds?.length ?? 0;
    const unusedTags = rows ?? 0;
    __log.info(`[Media Tag] Cleaned dirtyMappings=${dirtyMappings}, unusedTags=${unusedTags}`);
    return { dirtyMappings, unusedTags };
}

/**
 * 批量处理标签文本并转换为 tagId 列表
 * @param {string[]} tags - 标签列表
 * @returns {Promise<number[]>}
 */
async function handleTags(tags) {
    const tagIds = new Set();
    if (Array.isArray(tags)) {
        for (const tag of tags) {
            const tagId = await addTag(tag);
            tagIds.add(tagId);
        }
    }
    return Array.from(tagIds);
}

async function addTag(tag) {
    const exists = await tagsRep.selectOneByName(tag);
    if (exists) {
        return exists.id;
    }
    const { lastId } = await tagsRep.insertOne(tag);
    return lastId;
}
