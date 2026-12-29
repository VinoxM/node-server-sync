import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { authAuthenticated } from '#modules/account/utils/authPolicyUtil.js';
import { TODO_SYNC_ENTITY_TYPES } from '#modules/magicBook/constants/magicBookConst.js';
import { getBaselineSnapshot, pullChanges, pushChanges } from '#modules/magicBook/service/syncService.js';
import { getRequestRealIp } from '#utils/requestUtil.js';

const { POST } = apiMethodConst;
const needAuthMagicBookAll = authAuthenticated(MAGIC_BOOK_ALL_CLIENTS);
const needAuthDesktopOnly = authAuthenticated([NEED_AUTH_CLIENT.MAGIC_BOOK]);
const needSecret = () => 'mAou5820.magic-book';

/**
 * 按客户端标识解析可访问的同步实体白名单（非桌面端仅允许操作 Todo 实体）
 * @param {ApiRequest} req
 * @returns {ReadonlyArray<string>|null}
 */
const resolveAllowedEntityTypes = (req) => {
    const clientId = req.userInfo?.clientId;
    return clientId === NEED_AUTH_CLIENT.MAGIC_BOOK ? null : TODO_SYNC_ENTITY_TYPES;
};

/**
 * 增量同步核心引擎路由模块 (`/magic-book/sync/*`)
 */
export default defineRoutes({
    basePath: '/magic-book/sync',
    defaults: {
        needSecret
    },

    /**
     * 增量变更拉取 (支持按 entity_types 实体过滤，非桌面端强制裁剪至 Todo 白名单)
     * 请求体参数：{ cursor?: number, limit?: number, entity_types?: Array<string> }
     */
    '/pull': {
        method: POST,
        needAuth: needAuthMagicBookAll,
        ignoreReturnPrint: true,
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            const { cursor, limit, entity_types, entityTypes } = req.body;
            const allowedEntityTypes = resolveAllowedEntityTypes(req);
            return pullChanges(uid, cursor, limit, {
                entityTypes: entity_types || entityTypes,
                allowedEntityTypes
            });
        }
    },

    /**
     * 增量变更提交 (支持泛型 scope_type, scope_id 与旧版 scope, profile_id，非桌面端强制拦截非 Todo 实体)
     * 请求体参数：{ device_id: string, changes: Array<object> }
     */
    '/push': {
        method: POST,
        needAuth: needAuthMagicBookAll,
        ignoreReturnPrint: true,
        preCheck: req => checkBodyKeysNotBlank(req, ['device_id']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            const { device_id, changes } = req.body;
            const allowedEntityTypes = resolveAllowedEntityTypes(req);
            return pushChanges(uid, device_id, changes, {
                allowedEntityTypes,
                touchMeta: {
                    clientId: req.userInfo?.clientId || null,
                    loginIp: getRequestRealIp(req)
                }
            });
        }
    },

    /**
     * 获取基准全量快照 (支持泛型作用域或指定档案过滤，仅桌面端访问)
     * 请求体参数：{ profile_id?: string, scope_type?: string, scope_id?: string }
     */
    '/snapshot': {
        method: POST,
        needAuth: needAuthDesktopOnly,
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            const { profile_id, scope_type, scope_id } = req.body;
            return getBaselineSnapshot(uid, { profileId: profile_id, scopeType: scope_type, scopeId: scope_id });
        }
    }
});
