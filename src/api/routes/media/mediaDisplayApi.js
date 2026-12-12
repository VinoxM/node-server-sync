import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import categoriesRep from '#modules/media/repository/categoriesRep.js';
import authorsRep from '#modules/media/repository/authorsRep.js';
import videoTagMapRep from '#modules/media/repository/videoTagMapRep.js';
import {
    checkBodyKeyMatch,
    checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray,
    checkBodyKeysNotBlank, checkBodyKeysNotNull, checkQueryKeyNotBlank
} from '#utils/preCheckUtil.js';
import { checkVideoFilterRules } from '#modules/media/service/mediaFilterService.js';
import { checkCategoryExistsByInside, searchVideos } from '#modules/media/service/mediaVideoService.js';
import { getMinioClientMatchers } from '#modules/media/service/mediaMinioService.js';
import videoMinioRep from '#modules/media/repository/videoMinioRep.js';
import videosRep from '#modules/media/repository/videosRep.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { addUserFavorites, checkFavorites, getUserFavorites, removeUserFavorites } from '#modules/media/service/mediaFavoritesService.js';
import { FAVORITES_TARGET_TYPE } from '#modules/media/constants/favoritesConst.js';
import { getPlaylistByVideoId } from '#modules/media/service/mediaPlaylistService.js';
import {
    clearMediaVideoProgress,
    deleteMediaVideoProgress,
    getMediaVideoProgress,
    getUserMediaPlayHistory,
    saveMediaVideoProgress
} from '#modules/media/service/mediaProgressService.js';
import { NEED_AUTH_CLIENT } from '#constants/authorizationConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authAnyOf, authAuthenticated, authManage, authOptional, authPat, authPublic } from '#modules/account/utils/authPolicyUtil.js';
import {
    displaySupporter,
    ensureVideoAccess,
    insideConditionalPermission,
    isInsideRequest,
    needAuthWhenInside
} from '#modules/media/supporter/mediaCheckSupporter.js';

const { GET, POST } = apiMethodConst;

const needMediaAuth = authAuthenticated([NEED_AUTH_CLIENT.MEDIA]);
const needMediaInsideAwareAuth = authAuthenticated([NEED_AUTH_CLIENT.MEDIA], {
    conditionalPermissions: [insideConditionalPermission]
});
const needInsideAuth = needAuthWhenInside([NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE]);
const needCheckPolicyAuth = authAnyOf(
    authManage(PERMISSION.MEDIA_MANAGE),
    authPat(PERMISSION.MEDIA_INGEST)
);
const { needSecret, checkInsideSecret } = displaySupporter;

/**
 * 媒体视频前台展示、播放与检索路由模块 (`/media/display/*`)
 */
export default defineRoutes({
    basePath: '/media/display',
    defaults: {
        allowCIDR,
        needSecret
    },

    /**
     * 获取 24 小时内最新入库视频数量 (角标)
     */
    '/getNewestCount': {
        method: GET,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: (/** @type {ApiRequest} */ req) => videosRep.countForCardView(isInsideRequest(req))
    },

    /**
     * 复合条件分页检索视频列表
     * 请求体参数：MediaSearchOptions
     */
    '/searchVideos': {
        method: POST,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => searchVideos(req.body, isInsideRequest(req), req.actor?.uid ?? req.userInfo?.id)
    },

    /**
     * 获取分类列表 (区分普通分类与内部私密分类)
     */
    '/getCategories': {
        method: POST,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: (/** @type {ApiRequest} */ req) => categoriesRep.selectByInside(isInsideRequest(req)).then(({ data }) => data)
    },

    /**
     * 获取指定分类下的创作者列表 (支持按最新上传与收藏优先排序)
     * 请求体参数：{ categoryId: number, authorName?: string }
     */
    '/getAuthors': {
        method: POST,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'categoryId') && checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => {
            const categoryId = req.body['categoryId'];
            const inside = parseInt(req.headers['inside']);
            await checkCategoryExistsByInside(categoryId, inside);
            const uid = req.actor?.uid ?? req.userInfo?.id;
            if (uid) {
                return authorsRep.selectAuthorsByLatestUploadWithFavorites(categoryId, req.body['authorName'], uid).then(({ data }) => data);
            }
            return authorsRep.selectAuthorsByLatestUpload(categoryId, req.body['authorName']).then(({ data }) => data);
        }
    },

    /**
     * 获取指定分类下的标签列表及使用频次统计
     * 请求体参数：{ categoryId: number, videoId?: number }
     */
    '/getTags': {
        method: POST,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'categoryId') && checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => {
            const { videoId, categoryId } = req.body;
            const inside = parseInt(req.headers['inside']);
            await checkCategoryExistsByInside(categoryId, inside);
            return videoTagMapRep.selectTagsWithCount(categoryId, videoId).then(({ data }) => data);
        }
    },

    /**
     * 查询单视频基础播放信息 (标题、分类、作者等)
     * 请求体参数：{ videoId: number }
     */
    '/getVideoDetail': {
        method: POST,
        needAuth: authOptional(),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            await ensureVideoAccess(req, req.body.videoId);
            return videosRep.selectForPlay(req.body.videoId);
        }
    },

    /**
     * 查询指定视频已就绪的视频源播放列表
     * 请求体参数：{ videoId: number }
     */
    '/getSources': {
        method: POST,
        needAuth: authOptional(),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            await ensureVideoAccess(req, req.body['videoId']);
            return videoMinioRep.selectSourceByVideoId(req.body['videoId']).then(({ data }) => data);
        }
    },

    /**
     * 查询指定视频已就绪的弹幕资源列表
     * 请求体参数：{ videoId: number }
     */
    '/getBarrage': {
        method: POST,
        needAuth: authOptional(),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            await ensureVideoAccess(req, req.body['videoId']);
            return videoMinioRep.selectBarrageByVideoId(req.body['videoId']).then(({ data }) => data);
        }
    },

    /**
     * 批量校验视频是否符合黑白名单规则与入库可行性（人机双通道：后台管理员 OR 持 media:ingest 权限的 PAT 自动化脚本）
     * 请求体参数：{ category: string, rules: MediaFilterCheckRule[] }
     */
    '/videos/checkPolicy': {
        method: POST,
        needAuth: needCheckPolicyAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['category']) && checkBodyKeyNotEmptyArray(req, 'rules'),
        callback: (/** @type {ApiRequest} */ req) => checkVideoFilterRules(req.body)
    },

    /**
     * 获取当前 MinIO 客户端标签与路由匹配正则列表
     */
    '/getClientMatchers': {
        method: POST,
        needAuth: authPublic(),
        callback: (/** @type {ApiRequest} */ req) => getMinioClientMatchers(req.body)
    },

    // ================= 收藏相关 =================

    /**
     * 获取用户收藏的视频列表（传 pageNum/pageSize 返回分页对象，不传兼容返回全量数组）
     * 请求体参数：{ pageNum?: number, pageSize?: number }
     */
    '/getFavoritesVideo': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.actor?.uid ?? req.userInfo?.id;
            uid || __throwMessage('Permission denied.', -401, 401);
            return getUserFavorites(uid, FAVORITES_TARGET_TYPE.VIDEO, isInsideRequest(req), {
                pageNum: req.body?.pageNum,
                pageSize: req.body?.pageSize
            });
        }
    },

    /**
     * 获取用户收藏的创作者列表（传 pageNum/pageSize 返回分页对象，不传兼容返回全量数组）
     * 请求体参数：{ pageNum?: number, pageSize?: number }
     */
    '/getFavoritesAuthor': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.actor?.uid ?? req.userInfo?.id;
            uid || __throwMessage('Permission denied.', -401, 401);
            return getUserFavorites(uid, FAVORITES_TARGET_TYPE.AUTHOR, isInsideRequest(req), {
                pageNum: req.body?.pageNum,
                pageSize: req.body?.pageSize
            });
        }
    },

    /**
     * 添加一条收藏记录 (创作者或视频)
     * 请求体参数：{ targetType: '1'|'2', targetId: number }
     */
    '/addFavorites': {
        method: POST,
        needAuth: needMediaAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyMatch(req, 'targetType', [Object.values(FAVORITES_TARGET_TYPE).join('|')]) && checkBodyKeyNotBlank(req, 'targetId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.actor?.uid ?? req.userInfo?.id;
            uid || __throwMessage('Permission denied.', -401, 401);
            if (req.body.targetType === FAVORITES_TARGET_TYPE.VIDEO) {
                await ensureVideoAccess(req, req.body.targetId);
            }
            return addUserFavorites(uid, req.body.targetType, req.body.targetId);
        }
    },

    /**
     * 取消/删除一条收藏记录
     * 请求体参数：{ targetType: '1'|'2', targetId: number }
     */
    '/removeFavorites': {
        method: POST,
        needAuth: needMediaAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyMatch(req, 'targetType', [Object.values(FAVORITES_TARGET_TYPE).join('|')]) && checkBodyKeyNotBlank(req, 'targetId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.actor?.uid ?? req.userInfo?.id;
            uid || __throwMessage('Permission denied.', -401, 401);
            return removeUserFavorites(uid, req.body.targetType, req.body.targetId);
        }
    },

    /**
     * 批量检查用户对多个目标的收藏状态
     * 请求体参数：{ payload: Array<{ targetId: number, targetType: string }> }
     */
    '/checkFavorites': {
        method: POST,
        needAuth: needMediaAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotEmptyArray(req, 'payload'),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.actor?.uid ?? req.userInfo?.id;
            uid || __throwMessage('Permission denied.', -401, 401);
            return checkFavorites(uid, req.body.payload);
        }
    },

    // ================= 播单相关 =================

    /**
     * 根据视频 ID 查询所属播单列表及可播放视频清单
     */
    '/getVideoPlaylists': {
        method: GET,
        needAuth: authOptional(),
        preCheck: (/** @type {ApiRequest} */ req) => checkQueryKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            await ensureVideoAccess(req, req.query.videoId);
            return getPlaylistByVideoId(req.query.videoId);
        }
    },

    // ================= 播放历史与进度相关 =================

    /**
     * 分页获取当前用户在当前主题下的媒体播放历史
     * 请求体参数：{ pageNum?: number, pageSize?: number }
     */
    '/getUserPlayHistory': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || req.actor?.userInfo;
            userInfo || __throwMessage('Permission denied.', -401, 401);
            return getUserMediaPlayHistory(userInfo, isInsideRequest(req), req.body?.pageNum, req.body?.pageSize);
        }
    },

    /**
     * 保存当前用户在指定视频与分 P 下的播放进度
     * 请求体参数：{ videoId: number, sourceId: number, currentTime: number, duration?: number }
     */
    '/saveProgress': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeysNotBlank(req, ['videoId', 'sourceId'])
            && checkBodyKeysNotNull(req, ['currentTime']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || req.actor?.userInfo;
            userInfo || __throwMessage('Permission denied.', -401, 401);
            const { videoId, sourceId, currentTime, duration } = req.body;
            return saveMediaVideoProgress(userInfo, isInsideRequest(req), { videoId, sourceId, currentTime, duration });
        }
    },

    /**
     * 获取当前用户在指定视频下的云端播放进度
     * 请求体参数：{ videoId: number }
     */
    '/getProgress': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req) && checkBodyKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || req.actor?.userInfo;
            userInfo || __throwMessage('Permission denied.', -401, 401);
            return getMediaVideoProgress(userInfo, isInsideRequest(req), req.body.videoId);
        }
    },

    /**
     * 删除当前用户在当前主题下的单个或多个视频播放历史
     * 请求体参数：{ videoId: number | number[] }
     */
    '/delProgress': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req) && checkBodyKeysNotNull(req, ['videoId']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || req.actor?.userInfo;
            userInfo || __throwMessage('Permission denied.', -401, 401);
            return deleteMediaVideoProgress(userInfo, isInsideRequest(req), req.body.videoId);
        }
    },

    /**
     * 清空当前用户在当前主题下的全部播放历史
     */
    '/clearProgress': {
        method: POST,
        ignoreSecret: true,
        needAuth: needMediaInsideAwareAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || req.actor?.userInfo;
            userInfo || __throwMessage('Permission denied.', -401, 401);
            return clearMediaVideoProgress(userInfo, isInsideRequest(req));
        }
    }
});
