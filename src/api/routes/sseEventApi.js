import { defineRoutes } from '#utils/defineUtil.js';
import { storeSSE } from '#modules/socket/sseStorage.js';
import { NOTIFICATION_CHANNEL } from '#modules/notification/constants/notificationConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { authPublic } from '#modules/account/utils/authPolicyUtil.js';

const { GET, POST } = apiMethodConst;
const needNotificationSecret = () => 'mAou5820.notification';

/**
 * Server-Sent Events (SSE) 长连接建立路由模块
 */
export default defineRoutes({
    /**
     * 通用 SSE 协议分发基座 (`/events?channel=...`)
     * 路由层仅作为公开分发入口，具体 CIDR / 密钥 / RBAC 鉴权与业务校验下沉至各 SSE 频道声明并由 SSEStore 统一执行
     */
    '/events': {
        method: GET,
        ignoreTrace: true,
        ignoreSecret: true,
        needAuth: authPublic(),
        maybeStream: true,
        ignoreReturn: true,
        callback: (/** @type {ApiRequest} */ req, /** @type {ApiResponse} */ res) => storeSSE(req, res, { publicEntry: true })
    },

    /**
     * 统一用户认证与受众路由通知 SSE 接入端点 (`POST /events/notification`)
     * 经 AuthEngine 完成 Bearer Token、client-id、device-id 与实时 RBAC 校验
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
