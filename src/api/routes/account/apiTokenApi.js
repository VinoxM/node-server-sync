import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import apiTokenService from '#modules/account/service/apiTokenService.js';
import { resolveUserAccess } from '#modules/account/service/rbacService.js';

const { POST } = apiMethodConst;
const needAuth = Object.freeze({
    clients: Object.freeze([...MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.ACCOUNT])
});
const needSecret = () => 'mAou5820.magic-book';

/**
 * 多用户个人访问令牌 (PAT) 自助管理路由 (`/account/api-token/*`)
 */
export default defineRoutes({
    basePath: '/account/api-token',

    /**
     * 签发个人访问令牌（仅本次响应返回完整明文，强制开启 ignoreReturnPrint 防日志泄露）
     * 请求体：{ name: string, scopes?: string[], expire_days?: number | null }
     */
    '/create': {
        method: POST,
        needAuth,
        needSecret,
        ignoreReturnPrint: true,
        preCheck: req => checkBodyKeysNotBlank(req, ['name']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            const clientId = req.userInfo?.clientId;
            const permissions = Array.isArray(req.userInfo?.permissions) ? req.userInfo.permissions : null;
            return apiTokenService.createApiToken(uid, req.body, { clientId, permissions });
        }
    },

    /**
     * 查询当前登录客户端与当前用户有权签发的 PAT Scope 元数据列表
     */
    '/scopes': {
        method: POST,
        needAuth,
        needSecret,
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            const clientId = req.userInfo?.clientId;
            const permissions = Array.isArray(req.userInfo?.permissions)
                ? req.userInfo.permissions
                : (uid ? (await resolveUserAccess(uid)).permissions : null);
            return apiTokenService.listAvailableScopes({ clientId, permissions });
        }
    },

    /**
     * 列举当前登录用户的个人访问令牌（脱敏列表）
     * 请求体：{ include_revoked?: boolean }
     */
    '/list': {
        method: POST,
        needAuth,
        needSecret,
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            return apiTokenService.listApiTokens(uid, req.body);
        }
    },

    /**
     * 吊销指定令牌（仅允许操作当前登录用户自己的令牌）
     * 请求体：{ id: string }
     */
    '/revoke': {
        method: POST,
        needAuth,
        needSecret,
        preCheck: req => checkBodyKeysNotBlank(req, ['id']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            return apiTokenService.revokeApiToken(uid, req.body?.id);
        }
    }
});
