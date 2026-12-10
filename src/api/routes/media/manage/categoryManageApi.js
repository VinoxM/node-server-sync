import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import {
    checkBodyKeyMatch, checkBodyKeyNotBlank, checkBodyKeysNotBlank
} from '#utils/preCheckUtil.js';
import { addCategory, deleteCategory } from '#modules/media/service/mediaVideoService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const { needSecret } = managementSupporter;

/**
 * 媒体后台分类管理路由模块 (`/media/manage/category/*`)
 */
export default defineRoutes({
    basePath: '/media/manage/category',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE)
    },

    /**
     * 创建媒体分类
     * 请求体参数：{ category: string, inside: number(0|1) }
     */
    '/create': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['category', 'inside']) && checkBodyKeyMatch(req, 'inside', ['[0|1]']),
        callback: (/** @type {ApiRequest} */ req) => addCategory(req.body['category'], req.body['inside'])
    },

    /**
     * 删除指定分类
     * 请求体参数：{ id: number }
     */
    '/delete': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => deleteCategory(req.body['id'])
    }
});
