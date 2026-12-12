import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import {
    checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray,
    checkBodyKeysNotBlank, checkBodyKeysNotNull
} from '#utils/preCheckUtil.js';
import { updateVideoStatusByVideoMinioStatus } from '#modules/media/service/mediaMinioService.js';
import {
    checkVideoCanAdd, createVideo,
    removeVideo, removeVideoBatch,
    updateVideoTags, updateVideoTitle
} from '#modules/media/service/mediaVideoService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authAnyOf, authManage, authPat } from '#modules/account/utils/authPolicyUtil.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const { needSecret } = managementSupporter;
const needIngestDualAuth = authAnyOf(
    authManage(PERMISSION.MEDIA_MANAGE),
    authPat(PERMISSION.MEDIA_INGEST)
);

/**
 * 媒体后台视频管理路由模块 (`/media/manage/videos/*`)
 */
export default defineRoutes({
    basePath: '/media/manage/videos',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE)
    },

    /**
     * 前置检查视频是否可入库添加（人机双通道：后台管理员 OR 持 media:ingest 权限的 PAT 自动化脚本）
     * 请求体参数：{ category: string, author: string, uniqueId?: string }
     */
    '/preCheck': {
        method: POST,
        needAuth: needIngestDualAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['category', 'author']),
        callback: (/** @type {ApiRequest} */ req) => checkVideoCanAdd(req.body)
    },

    /**
     * 创建视频并触发封面/视频源/弹幕解析（人机双通道：后台管理员 OR 持 media:ingest 权限的 PAT 自动化脚本）
     * 请求体参数：MediaCreateOptions
     */
    '/create': {
        method: POST,
        needAuth: needIngestDualAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotNull(req, ['title', 'author', 'category', 'uploadTime']),
        callback: (/** @type {ApiRequest} */ req) => createVideo(req.body)
    },

    /**
     * 修改视频标题
     * 请求体参数：{ id: number, title: string }
     */
    '/updateTitle': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['id', 'title']),
        callback: (/** @type {ApiRequest} */ req) => updateVideoTitle(req.body['id'], req.body['title'])
    },

    /**
     * 更新视频标签 (UPDATE / ADD / REMOVE)
     * 请求体参数：{ id: number, operator: string, tags: string[] }
     */
    '/updateTags': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['id', 'operator']) && checkBodyKeyNotEmptyArray(req, 'tags'),
        callback: (/** @type {ApiRequest} */ req) => updateVideoTags(req.body['id'], req.body['tags'], req.body['operator'])
    },

    /**
     * 级联删除单个视频（清理 MinIO 对象、本地文件、标签、收藏与播单）
     * 请求体参数：{ id: number }
     */
    '/delete': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => removeVideo(req.body['id'])
    },

    /**
     * 批量删除视频
     * 请求体参数：{ ids: number[] }
     */
    '/deleteBatch': {
        method: POST,
        maybeStream: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotEmptyArray(req, 'ids'),
        callback: (/** @type {ApiRequest} */ req) => removeVideoBatch(req.body['ids'])
    },

    /**
     * 重新根据关联 MinIO 资源推导并刷新视频综合状态与存储容量
     * 请求体参数：{ id: number }
     */
    '/retryCalculation': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => updateVideoStatusByVideoMinioStatus(req.body['id'])
    }
});
