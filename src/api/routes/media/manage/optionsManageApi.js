import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { getOptions, updateOption } from '#modules/media/service/mediaOptionsService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const { needSecret } = managementSupporter;

/**
 * 媒体后台系统配置项管理路由模块 (`/media/manage/options/*`)
 */
export default defineRoutes({
    basePath: '/media/manage/options',
    defaults: {
        allowCIDR,
        needSecret
    },

    /**
     * 获取媒体模块全量配置项
     * TODO(Phase 2B): 待 node-manage 补齐 generateAuthOptions 后收口为 authManage(PERMISSION.MEDIA_MANAGE)
     */
    '/getAllOptions': {
        method: POST,
        callback: () => getOptions()
    },

    /**
     * 修改单条配置项
     * 请求体参数：{ id: number, value: string, description: string }
     */
    '/updateOne': {
        method: POST,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['id', 'value', 'description']),
        callback: (/** @type {ApiRequest} */ req) => updateOption(req.body.id, req.body.description, req.body.value)
    }
});
