import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyNotBlank, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { getFilterRulesByCategory, handleFilterRule } from '#modules/media/service/mediaFilterService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const { needSecret } = managementSupporter;

/**
 * 媒体后台策略规则管理路由模块 (`/media/manage/policy/*`)
 */
export default defineRoutes({
    basePath: '/media/manage/policy',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE)
    },

    /**
     * 获取指定分类下的黑白名单过滤规则集合
     * 请求体参数：{ category: string }
     */
    '/getRules': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'category'),
        callback: (/** @type {ApiRequest} */ req) => getFilterRulesByCategory(req.body['category'])
    },

    /**
     * 添加黑白名单过滤规则
     * 请求体参数：{ category: string, type: number, value: string, operator: '0'|'1' }
     */
    '/addRule': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['category', 'type', 'value', 'operator']),
        callback: (/** @type {ApiRequest} */ req) => handleFilterRule(req.body)
    },

    /**
     * 删除黑白名单过滤规则
     * 请求体参数：{ category: string, type: number, value: string, operator: '0'|'1' }
     */
    '/removeRule': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['category', 'type', 'value', 'operator']),
        callback: (/** @type {ApiRequest} */ req) => handleFilterRule(req.body, false)
    }
});
