import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import {
    checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank
} from '#utils/preCheckUtil.js';
import {
    addPlaylistVideo, addPlaylistVideoBatch, createPlaylist,
    getPlaylistById, getPlaylistsByVideoId,
    removePlaylist, removePlaylistVideo, removePlaylistVideos,
    searchPlaylist, updatePlaylistTitle,
    updatePlaylistVideoSort, updatePlaylistVideoSortBatch
} from '#modules/media/service/mediaPlaylistService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT, needAuthSingleClient } from '#common/constants/authorizationConst.js';
import { ensureVideoAccess, isInsideRequest, managementSupporter, needAuthWhenInside } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const needAuth = needAuthSingleClient.MANAGE;
const needInsideAuth = needAuthWhenInside([NEED_AUTH_CLIENT.MANAGE]);
const { checkInsideSecret } = managementSupporter;

/**
 * 媒体后台播单管理路由模块 (`/media/manage/playlist/*`)
 */
export default defineRoutes({
    basePath: "/media/manage/playlist",

    /**
     * 根据视频 ID 查询所属播单列表
     * 请求体参数：{ videoId: number }
     */
    "/getByVideo": {
        method: POST,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            await ensureVideoAccess(req, req.body.videoId, [NEED_AUTH_CLIENT.MANAGE]);
            return getPlaylistsByVideoId(req.body.videoId);
        }
    },

    /**
     * 分页多条件检索播单列表
     * 请求体参数：{ categoryId?: number, title?: string, pageNum?: number, pageSize?: number }
     */
    "/getSearch": {
        method: POST,
        ignoreSecret: true,
        needAuth: needInsideAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req),
        callback: async (/** @type {ApiRequest} */ req) => searchPlaylist(req.body, isInsideRequest(req))
    },

    /**
     * 创建播单
     * 请求体参数：{ categoryId: number, title: string }
     */
    "/create": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeysNotBlank(req, ['categoryId', 'title']),
        callback: async (/** @type {ApiRequest} */ req) => createPlaylist(req.body.categoryId, req.body.title)
    },

    /**
     * 修改播单标题
     * 请求体参数：{ id: number, title: string }
     */
    "/updateTitle": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeysNotBlank(req, ['id', 'title']),
        callback: async (/** @type {ApiRequest} */ req) => updatePlaylistTitle(req.body.id, req.body.title)
    },

    /**
     * 删除播单
     * 请求体参数：{ id: number }
     */
    "/remove": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeyNotBlank(req, 'id'),
        callback: async (/** @type {ApiRequest} */ req) => removePlaylist(req.body.id)
    },

    /**
     * 获取指定播单关联的视频列表
     * 请求体参数：{ id: number }
     */
    "/videos": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeyNotBlank(req, 'id'),
        callback: async (/** @type {ApiRequest} */ req) => getPlaylistById(req.body.id)
    },

    /**
     * 向播单添加视频
     * 请求体参数：{ id: number, videoId: number, sort?: number }
     */
    "/addVideo": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeysNotBlank(req, ['id', 'videoId']),
        callback: async (/** @type {ApiRequest} */ req) => addPlaylistVideo(req.body.id, req.body.videoId, req.body.sort)
    },

    /**
     * 批量向播单添加视频
     * 请求体参数：{ arr: Array<{ id: number, videoId: number, sort?: number }> }
     */
    "/addVideoBatch": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeyNotEmptyArray(req, 'arr'),
        callback: async (/** @type {ApiRequest} */ req) => addPlaylistVideoBatch(req.body.arr)
    },

    /**
     * 修改播单内视频排序权重
     * 请求体参数：{ id: number, videoId: number, sort: number }
     */
    "/updateVideoSort": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeysNotBlank(req, ['id', 'videoId', 'sort']),
        callback: async (/** @type {ApiRequest} */ req) => updatePlaylistVideoSort(req.body.id, req.body.videoId, req.body.sort)
    },

    /**
     * 批量修改播单关联视频的排序权重
     * 请求体参数：{ arr: Array<{ id: number, sort: number }> }
     */
    "/updateVideoSortBatch": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeyNotEmptyArray(req, "arr"),
        callback: async (/** @type {ApiRequest} */ req) => updatePlaylistVideoSortBatch(req.body.arr)
    },

    /**
     * 从播单中移除单个视频
     * 请求体参数：{ id: number, videoId: number }
     */
    "/removeVideo": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeysNotBlank(req, ['id', 'videoId']),
        callback: async (/** @type {ApiRequest} */ req) => removePlaylistVideo(req.body.id, req.body.videoId)
    },

    /**
     * 从播单中批量移除多个视频
     * 请求体参数：{ id: number, videos: number[] }
     */
    "/removeVideoBatch": {
        method: POST,
        ignoreSecret: true,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkInsideSecret(req)
            && checkBodyKeyNotBlank(req, 'id') && checkBodyKeyNotEmptyArray(req, 'videos'),
        callback: async (/** @type {ApiRequest} */ req) => removePlaylistVideos(req.body.id, req.body.videos)
    }
});
