import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { decryptionBodyKeys } from '#utils/preHandleUtil.js';
import { getRequestDeviceId, getRequestRealIp, getRequestTokenHash } from '#utils/requestUtil.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { USER_ROLE } from '#modules/account/constants/roleConst.js';
import {
    createAccountByAdmin,
    getMyAccess,
    getRbacMeta,
    listUsersWithRoles,
    resetPassword,
    resetUserPasswordByAdmin,
    resolveUserAccess,
    updateUserRoles,
    userLogin,
    userLogout
} from '#modules/account/service/accountService.js';
import {
    listUnifiedUserSessions,
    removeUserDevice,
    renameUserDevice,
    revokeUnifiedClientSessions,
    revokeUnifiedOtherSessions,
    revokeUnifiedSession
} from '#modules/account/service/userDeviceService.js';
import {
    decodeAuthorization,
    verifyClient
} from '#modules/authorization/authorizationService.js';

const { POST } = apiMethodConst;

/** 获取鉴权模块通信秘钥 */
const needSecret = () => 'mAou5820.authorization';

const needAccountAuth = Object.freeze({
    clients: Object.freeze([NEED_AUTH_CLIENT.ACCOUNT])
});

const needUserReadAuth = Object.freeze({
    clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
    permissions: Object.freeze([PERMISSION.USER_READ])
});

const needUserManageAuth = Object.freeze({
    clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
    permissions: Object.freeze([PERMISSION.USER_MANAGE])
});

const needAdminUserManageAuth = Object.freeze({
    clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
    roles: Object.freeze([USER_ROLE.ADMIN]),
    permissions: Object.freeze([PERMISSION.USER_MANAGE])
});

/**
 * 用户账户、身份认证、跨端设备会话与 RBAC 角色管理路由模块 (`/auth/*`)
 */
export default defineRoutes({
    basePath: "/auth",

    /**
     * 管理员创建新用户接口（仅限内网 client-manage 的 admin 管理员调用，服务端生成一次性随机初始密码）
     * 请求体参数：{ uname: string, roles?: string[] }
     * 响应：{ uid: number, uname: string, roles: string[], initialPassword: string }
     */
    "/register": {
        method: POST,
        allowCIDR,
        needSecret,
        needAuth: needAdminUserManageAuth,
        ignoreReturnPrint: true,
        preCheck: req => checkBodyKeysNotBlank(req, ['uname']),
        callback: async (/** @type {ApiRequest} */ req) => createAccountByAdmin(req.body.uname, {
            roles: req.body?.roles
        })
    },

    /**
     * 用户修改/重置密码接口（仅限 client-account 已登录用户修改本人密码）
     * 请求体参数：{ uname?: string, password: string(原密码密文), newPassword: string(新密码密文) }
     */
    '/resetPassword': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['password', 'newPassword']),
        preHandle: req => decryptionBodyKeys(req, ['password', 'newPassword']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const currentUname = String(userInfo?.uname || '').trim();
            if (!currentUname) {
                __throwMessage('Permission denied.', -401, 401);
            }
            const requestedUname = typeof req.body?.uname === 'string' ? req.body.uname.trim() : '';
            if (requestedUname && requestedUname !== currentUname) {
                __throwMessage('Forbidden: cannot reset another user password.', -403, 403);
            }
            return resetPassword(currentUname, req.body.password, req.body.newPassword);
        }
    },

    /**
     * 用户登录认证接口
     * 请求头：client-id、client-secret、secret、device-id（阶段1可选，阶段2必填）
     * 请求体参数：{ uname: string, password: string(AES加密密文), deviceName?: string, platform?: string }
     * 响应：AES 加密后的 Token 凭证密文
     */
    '/login': {
        method: POST,
        needSecret,
        preCheck: req => checkBodyKeysNotBlank(req, ['uname', 'password']),
        preHandle: req => decryptionBodyKeys(req, ['password']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const clientId = verifyClient(req);
            return userLogin(req.body.uname, req.body.password, clientId, {
                loginIp: getRequestRealIp(req),
                userAgent: req.headers?.['user-agent'] || '',
                deviceId: getRequestDeviceId(req),
                deviceName: req.body?.deviceName,
                platform: req.body?.platform
            });
        }
    },

    /**
     * 用户注销/退出登录接口（销毁当前 Token，默认解绑设备 tokenHash，传 removeDevice=true 则同步删除设备记录）
     * 请求体参数：{ removeDevice?: boolean }
     */
    '/logout': {
        method: POST,
        needSecret,
        needAuth: true,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const hash = getRequestTokenHash(req);
            return userLogout(hash, {
                uid: userInfo?.id,
                clientId: userInfo?.clientId,
                deviceId: userInfo?.deviceId,
                removeDevice: Boolean(req.body?.removeDevice)
            });
        }
    },

    /**
     * 校验当前 Token 登录有效性并返回用户基础信息、角色与权限列表
     * 响应：{ uid, uname, roles, permissions }
     */
    '/checkAuth': {
        method: POST,
        needSecret,
        needAuth: true,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const access = userInfo?.roles && userInfo?.permissions
                ? { roles: userInfo.roles, permissions: userInfo.permissions }
                : await resolveUserAccess(userInfo?.id);
            return {
                uid: userInfo?.id,
                uname: userInfo?.uname,
                roles: access.roles,
                permissions: access.permissions
            };
        }
    },

    /**
     * 当前登录用户的个人角色能力说明与有效权限自省（面向全部已登录用户）
     */
    '/myAccess': {
        method: POST,
        needSecret,
        needAuth: true,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return getMyAccess(userInfo?.id, userInfo?.clientId);
        }
    },

    /**
     * 列出当前登录用户在全端的「在线会话 + 离线已登记设备」融合视图（全量 camelCase，仅限 client-account）
     */
    '/sessions/list': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const currentHash = getRequestTokenHash(req);
            return listUnifiedUserSessions(userInfo?.id, currentHash);
        }
    },

    /**
     * 按脱敏 sessionId 下线当前用户的单个指定会话（可选联动移除设备记录，仅限 client-account）
     * 请求体参数：{ sessionId: string, removeDevice?: boolean }
     */
    '/sessions/revoke': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['sessionId']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return revokeUnifiedSession(userInfo?.id, req.body.sessionId, {
                removeDevice: Boolean(req.body?.removeDevice)
            });
        }
    },

    /**
     * 下线当前用户在指定客户端下的全部会话（默认保留当前会话，仅限 client-account）
     * 请求体参数：{ clientId: string, keepCurrent?: boolean, removeDevices?: boolean }
     */
    '/sessions/revokeClient': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['clientId']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const currentHash = getRequestTokenHash(req);
            const keepCurrent = req.body.keepCurrent !== false;
            return revokeUnifiedClientSessions(userInfo?.id, req.body.clientId, {
                keepCurrent,
                currentHash,
                removeDevices: Boolean(req.body?.removeDevices)
            });
        }
    },

    /**
     * 一键下线当前用户除当前会话外的全部其他端活跃会话（仅限 client-account）
     * 请求体参数：{ removeDevices?: boolean }
     */
    '/sessions/revokeOthers': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const currentHash = getRequestTokenHash(req);
            return revokeUnifiedOtherSessions(userInfo?.id, currentHash, {
                removeDevices: Boolean(req.body?.removeDevices)
            });
        }
    },

    /**
     * 自定义设备备注名（置空或 null 恢复默认自动识别名，仅限 client-account）
     * 请求体参数：{ clientId: string, deviceId: string, customName: string | null }
     */
    '/devices/rename': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['clientId', 'deviceId']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return renameUserDevice(userInfo?.id, {
                clientId: req.body.clientId,
                deviceId: req.body.deviceId,
                customName: req.body.customName
            });
        }
    },

    /**
     * 彻底移除已登记设备并级联踢出其绑定的活跃会话（仅限 client-account）
     * 请求体参数：{ clientId: string, deviceId: string }
     */
    '/devices/remove': {
        method: POST,
        needSecret,
        needAuth: needAccountAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['clientId', 'deviceId']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return removeUserDevice(userInfo?.id, {
                clientId: req.body.clientId,
                deviceId: req.body.deviceId
            });
        }
    },

    /**
     * 获取全站 RBAC 角色套餐与权限点元数据（供 node-manage 动态渲染，零硬编码）
     */
    '/admin/rbacMeta': {
        method: POST,
        allowCIDR,
        needSecret,
        needAuth: needUserReadAuth,
        callback: () => getRbacMeta()
    },

    /**
     * 查询全部用户脱敏列表及当前角色分配
     */
    '/admin/listUsers': {
        method: POST,
        allowCIDR,
        needSecret,
        needAuth: needUserReadAuth,
        callback: () => listUsersWithRoles()
    },

    /**
     * 调整指定用户的角色集合（防移除最后一名 admin，并联动清理缓存与精准回收失权客户端会话）
     * 请求体参数：{ uid: number, roles: string[] }
     */
    '/admin/updateUserRoles': {
        method: POST,
        allowCIDR,
        needSecret,
        needAuth: needUserManageAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid']) && checkBodyKeyNotEmptyArray(req, 'roles'),
        callback: (/** @type {ApiRequest} */ req) => updateUserRoles(req.body.uid, req.body.roles)
    },

    /**
     * 管理员重置非管理员用户密码（仅限内网 client-manage 的 admin 调用，禁止重置本人或其他 admin）
     * 请求体参数：{ uid: number }
     * 响应：{ uid: number, uname: string, temporaryPassword: string }
     */
    '/admin/resetUserPassword': {
        method: POST,
        allowCIDR,
        needSecret,
        needAuth: needAdminUserManageAuth,
        ignoreReturnPrint: true,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return resetUserPasswordByAdmin(userInfo?.id, req.body.uid);
        }
    }
});
