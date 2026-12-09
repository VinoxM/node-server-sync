import { API_FILTER_ORDER } from "#constants/filterOrderConst.js";
import { CLIENT_REQUIRED_PERMISSIONS } from "#modules/account/constants/permissionConst.js";
import { hasAllPermissions, hasAnyRole } from "#modules/account/utils/rbacUtil.js";
import { resolveUserAccess } from "#modules/account/service/rbacService.js";
import { touchDeviceActiveTime } from "#modules/account/service/userDeviceService.js";
import { decodeAuthorization } from "#modules/authorization/authorizationService.js";
import { getRequestRealIp } from "#utils/requestUtil.js";
import { defineFilter } from "#utils/defineUtil.js";

/**
 * 构造供 needAuth.when / needAuth.verify 使用的不可变请求上下文
 * 注：先浅拷贝再冻结，避免直接冻结原始 req.headers / req.query / req.params 影响后续中间件
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req
 * @returns {import('#types/routeTypes.d.ts').ApiAuthRequestContext}
 */
const createAuthRequestContext = (req) => Object.freeze({
    requestHeaders: Object.freeze({ ...(req.headers ?? {}) }),
    requestQuery: Object.freeze({ ...(req.query ?? {}) }),
    requestParams: Object.freeze({ ...(req.params ?? {}) })
});

/**
 * 用户鉴权与 RBAC 权限过滤器
 * 优先级: -79
 * 作用:
 * 1. 按需执行前置条件断言 (when) 与 Token/客户端白名单校验 (401)；
 * 2. 实时回填用户角色与展开后的有效权限 (`req.userInfo.roles` / `req.userInfo.permissions`)，兼容老 JWT；
 * 3. 强制校验客户端基线权限 (`CLIENT_REQUIRED_PERMISSIONS`)、路由细粒度 `permissions` 与可选 `roles` (403)；
 * 4. 可选执行后置自定义权限校验 (verify)。
 */
export default defineFilter({
    order: API_FILTER_ORDER.AUTHORIZATION,
    doFilter: async (resolve, reject, complete, { req, res, config }) => {
        const { needAuth } = config;
        if (needAuth !== undefined && needAuth !== null) {
            const needAuthBooleanFlag = typeof needAuth === 'boolean' && needAuth;
            const needAuthObjectFlag = typeof needAuth === 'object';
            const hasClientsLimit = needAuthObjectFlag && __isNotEmptyArray(needAuth.clients);
            const hasPermissionsLimit = needAuthObjectFlag && (
                (typeof needAuth.permissions === 'string' && __isNotBlank(needAuth.permissions))
                || __isNotEmptyArray(needAuth.permissions)
            );
            const hasRolesLimit = needAuthObjectFlag && __isNotEmptyArray(needAuth.roles);
            const hasWhen = needAuthObjectFlag && __isFunction(needAuth.when);
            const hasVerify = needAuthObjectFlag && __isFunction(needAuth.verify);

            if (needAuthBooleanFlag || hasClientsLimit || hasPermissionsLimit || hasRolesLimit || hasWhen || hasVerify) {
                const authReqCtx = (hasWhen || hasVerify) ? createAuthRequestContext(req) : null;
                if (hasWhen && !needAuth.when(authReqCtx)) {
                    return resolve({ req, res, config });
                }

                const userInfo = await decodeAuthorization(req);
                userInfo || __throwMessage('Permission denied.', -401, 401);
                if (hasClientsLimit && !needAuth.clients.includes(userInfo.clientId)) {
                    __throwMessage('Permission denied.', -401, 401);
                }

                // 实时加载用户存在性、启用状态、展示资料、角色与有效权限，兼容老 JWT 并在降权/禁用/硬删后立即生效
                const access = await resolveUserAccess(userInfo.id);
                if (!access.exists) {
                    __throwMessage('Permission denied.', -401, 401);
                }
                if (!access.isActive) {
                    __throwMessage('Account is disabled.', -403, 403);
                }
                const enrichedUserInfo = {
                    ...userInfo,
                    uname: access.uname || userInfo.uname,
                    nickname: access.nickname,
                    displayName: access.displayName,
                    avatarVersion: access.avatarVersion,
                    avatarUrl: access.avatarUrl,
                    status: access.status,
                    roles: access.roles,
                    permissions: access.permissions
                };

                // 1. 特权客户端基线权限校验（自动保护全部 MANAGE 后台路由）
                const clientBaselinePerms = CLIENT_REQUIRED_PERMISSIONS[enrichedUserInfo.clientId];
                if (clientBaselinePerms && !hasAllPermissions(access.permissions, clientBaselinePerms)) {
                    __throwMessage('Forbidden: insufficient permissions.', -403, 403);
                }

                // 2. 路由显式声明的细粒度权限点校验
                if (hasPermissionsLimit && !hasAllPermissions(access.permissions, needAuth.permissions)) {
                    __throwMessage('Forbidden: insufficient permissions.', -403, 403);
                }

                // 3. 路由可选角色白名单语法糖校验
                if (hasRolesLimit && !hasAnyRole(access.roles, needAuth.roles)) {
                    __throwMessage('Forbidden: insufficient role.', -403, 403);
                }

                if (hasVerify) {
                    const verifyCtx = Object.freeze({
                        ...authReqCtx,
                        userInfo: Object.freeze({
                            ...enrichedUserInfo,
                            roles: Object.freeze([...access.roles]),
                            permissions: Object.freeze([...access.permissions])
                        })
                    });
                    const passed = await needAuth.verify(verifyCtx);
                    passed || __throwMessage('Permission denied.', -401, 401);
                }
                req.userInfo = enrichedUserInfo;
                if (enrichedUserInfo.deviceId) {
                    touchDeviceActiveTime(enrichedUserInfo.id, enrichedUserInfo.deviceId, {
                        clientId: enrichedUserInfo.clientId,
                        loginIp: getRequestRealIp(req)
                    });
                }
            }
        }
        resolve({ req, res, config });
    },
});
