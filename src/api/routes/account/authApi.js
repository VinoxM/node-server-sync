import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { decryptionBodyKeys } from '#utils/preHandleUtil.js';
import { getRequestTokenHash } from '#utils/requestUtil.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import {
    getRbacMeta,
    listUsersWithRoles,
    registerAccount,
    resetPassword,
    resolveUserAccess,
    updateUserRoles,
    userLogin,
    userLogout
} from '#modules/account/service/accountService.js';
import { decodeAuthorization, verifyClient } from '#modules/authorization/authorizationService.js';

const { POST } = apiMethodConst;

/** 获取鉴权模块通信秘钥 */
const needSecret = () => 'mAou5820.authorization';

const needUserReadAuth = Object.freeze({
    clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
    permissions: Object.freeze([PERMISSION.USER_READ])
});

const needUserManageAuth = Object.freeze({
    clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
    permissions: Object.freeze([PERMISSION.USER_MANAGE])
});

/**
 * 用户账户、身份认证与 RBAC 角色管理路由模块 (`/auth/*`)
 */
export default defineRoutes({
    basePath: "/auth",

    /**
     * 用户注册接口
     * 请求体参数：{ uname: string, password: string(AES加密密文) }
     */
    "/register": {
        method: POST,
        needSecret,
        preCheck: req => checkBodyKeysNotBlank(req, ['uname', 'password']),
        preHandle: req => decryptionBodyKeys(req, ['password']),
        callback: async (/** @type {ApiRequest} */ req) => registerAccount(req.body.uname, req.body.password)
    },

    /**
     * 用户修改/重置密码接口
     * 请求体参数：{ uname: string, password: string(原密码密文), newPassword: string(新密码密文) }
     */
    '/resetPassword': {
        method: POST,
        needSecret,
        preCheck: req => checkBodyKeysNotBlank(req, ['uname', 'password', 'newPassword']),
        preHandle: req => decryptionBodyKeys(req, ['password', 'newPassword']),
        callback: async (/** @type {ApiRequest} */ req) => resetPassword(req.body.uname, req.body.password, req.body.newPassword)
    },

    /**
     * 用户登录认证接口
     * 请求体参数：{ uname: string, password: string(AES加密密文) }
     * 响应：AES 加密后的 Token 凭证密文
     */
    '/login': {
        method: POST,
        needSecret,
        preCheck: req => checkBodyKeysNotBlank(req, ['uname', 'password']),
        preHandle: req => decryptionBodyKeys(req, ['password']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const clientId = verifyClient(req);
            return userLogin(req.body.uname, req.body.password, clientId);
        }
    },

    /**
     * 用户注销/退出登录接口（销毁当前 Token）
     */
    '/logout': {
        method: POST,
        needSecret,
        needAuth: true,
        callback: (/** @type {ApiRequest} */ req) => {
            const hash = getRequestTokenHash(req);
            return userLogout(hash);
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
     * 调整指定用户的角色集合（防移除最后一名 admin，并联动清理缓存与高权限会话）
     * 请求体参数：{ uid: number, roles: string[] }
     */
    '/admin/updateUserRoles': {
        method: POST,
        allowCIDR,
        needSecret,
        needAuth: needUserManageAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid']) && checkBodyKeyNotEmptyArray(req, 'roles'),
        callback: (/** @type {ApiRequest} */ req) => updateUserRoles(req.body.uid, req.body.roles)
    }
});
