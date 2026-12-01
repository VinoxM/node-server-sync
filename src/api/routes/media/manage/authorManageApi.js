import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyNotBlank, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { addAuthor, cleanEmptyAuthor, deleteAuthor } from '#modules/media/service/mediaVideoService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { needAuthSingleClient } from '#common/constants/authorizationConst.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const needAuth = needAuthSingleClient.MANAGE;
const { needSecret } = managementSupporter;

/**
 * 媒体后台创作者管理路由模块 (`/media/manage/author/*`)
 */
export default defineRoutes({
    basePath: "/media/manage/author",

    /**
     * 创建创作者
     * 请求体参数：{ categoryId: number, name: string }
     */
    "/create": {
        method: POST,
        needSecret,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['categoryId', 'name']),
        callback: (/** @type {ApiRequest} */ req) => addAuthor(req.body['name'], req.body['categoryId'])
    },

    /**
     * 删除创作者
     * 请求体参数：{ id: number }
     */
    "/delete": {
        method: POST,
        needSecret,
        needAuth,
        allowCIDR,
        maybeStream: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => deleteAuthor(req.body['id'])
    },

    /**
     * 清理指定分类下无任何视频关联的孤儿创作者
     * 请求体参数：{ categoryId: number }
     */
    "/clean": {
        method: POST,
        needSecret,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['categoryId']),
        callback: (/** @type {ApiRequest} */ req) => cleanEmptyAuthor(req.body['categoryId'])
    }
});
