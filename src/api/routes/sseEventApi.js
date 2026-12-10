import { defineRoutes } from '#utils/defineUtil.js';
import { allowLanCIDR as allowCIDR } from "#constants/allowHostsConst.js";
import { checkQueryKeyValue } from "#utils/preCheckUtil.js";
import { storeSSE } from "#modules/socket/sseStorage.js";
import { NOTIFICATION_CHANNEL } from '#modules/notification/constants/notificationConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { authService } from '#modules/account/utils/authPolicyUtil.js';

const { GET, POST } = apiMethodConst;
const needNotificationSecret = () => 'mAou5820.notification';

/**
 * Server-Sent Events (SSE) 长连接建立路由模块
 */
export default defineRoutes({
    /**
     * 内网通用 SSE 客户端连接接入端点 (`/events?channel=...&secret=...`)
     * 仅允许 `allowPublicEntry !== false` 的内网频道（如 `executor`）接入
     */
    '/events': {
        method: GET,
        allowCIDR,
        ignoreTrace: true,
        ignoreSecret: true,
        needAuth: authService('sse-executor'),
        maybeStream: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkQueryKeyValue(req, 'secret', 'mAou5820.sseEvents', { errorStatus: 400 }),
        ignoreReturn: true,
        callback: (/** @type {ApiRequest} */ req, /** @type {ApiResponse} */ res) => storeSSE(req, res, { publicEntry: true })
    },

    /**
     * 统一用户认证与受众路由通知 SSE 接入端点 (`POST /events/notification`)
     * 经 authorizationFilter 完成 Bearer Token、client-id、device-id 与实时 RBAC 校验
     * 请求体：{ lastId?: number, channels?: string[], limit?: number }
     */
    '/events/notification': {
        method: POST,
        needSecret: needNotificationSecret,
        needAuth: true,
        ignoreTrace: true,
        maybeStream: true,
        ignoreReturn: true,
        callback: (/** @type {ApiRequest} */ req, /** @type {ApiResponse} */ res) => storeSSE(req, res, {
            channel: NOTIFICATION_CHANNEL.NOTIFICATION
        })
    }
});
