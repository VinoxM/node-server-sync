import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { getOptions, updateOption } from '#modules/media/service/mediaOptionsService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { needAuthSingleClient } from '#common/constants/authorizationConst.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const needAuth = needAuthSingleClient.MANAGE;
const { needSecret } = managementSupporter;

/**
 * 媒体后台系统配置项管理路由模块 (`/media/manage/options/*`)
 */
export default defineRoutes({
    basePath: "/media/manage/options",

    /**
     * 获取媒体模块全量配置项
     */
    "/getAllOptions": {
        method: POST,
        needSecret,
        allowCIDR,
        callback: () => getOptions()
    },

    /**
     * 修改单条配置项
     * 请求体参数：{ id: number, value: string, description: string }
     */
    "/updateOne": {
        method: POST,
        needSecret,
        needAuth,
        allowCIDR,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['id', 'value', 'description']),
        callback: (/** @type {ApiRequest} */ req) => updateOption(req.body.id, req.body.description, req.body.value)
    }
});
