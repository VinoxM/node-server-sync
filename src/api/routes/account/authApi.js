import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import apiContentTypeConst from '#constants/apiContentTypeConst.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { decryptionBodyKeys } from '#utils/preHandleUtil.js';
import { getRequestDeviceId, getRequestRealIp, getRequestTokenHash } from '#utils/requestUtil.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { USER_ROLE } from '#modules/account/constants/roleConst.js';
import { authAuthenticated, authManage, authPublic } from '#modules/account/utils/authPolicyUtil.js';
import {
    createAccountByAdmin,
    deleteUserByAdmin,
    getMyAccess,
    getRbacMeta,
    listUsersWithRoles,
    renameUserByAdmin,
    resetPasswordByUid,
    resetUserPasswordByAdmin,
    resolveUserAccess,
    setUserStatusByAdmin,
    updateMyProfile,
    updateUserRoles,
    userLogin,
    userLogout
} from '#modules/account/service/accountService.js';
import {
    deleteMyAvatar,
    streamUserAvatar,
    uploadMyAvatar
} from '#modules/account/service/accountAvatarService.js';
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
import { issueAuthTicket } from '#modules/authorization/authTicketService.js';

const { GET, POST } = apiMethodConst;
const { TYPE_MULTIPART } = apiContentTypeConst;
const AVATAR_UPLOAD_BODY_LIMIT = 512 * 1024;

/** 获取鉴权模块通信秘钥 */
const needSecret = () => 'mAou5820.authorization';

const needAccountAuth = authAuthenticated([NEED_AUTH_CLIENT.ACCOUNT]);
const needUserReadAuth = authManage(PERMISSION.USER_READ);
const needUserManageAuth = authManage(PERMISSION.USER_MANAGE);
const needAdminUserManageAuth = authManage(PERMISSION.USER_MANAGE, {
    roles: [USER_ROLE.ADMIN]
});

/**
 * 用户账户、身份认证、跨端设备会话与 RBAC 角色管理路由模块 (`/auth/*`)
 */
export default defineRoutes({
    basePath: "/auth",
    defaults: {
        needSecret
    },

    /**
     * 管理员创建新用户接口（仅限内网 client-manage 的 admin 管理员调用，服务端生成一次性随机初始密码）
     * 请求体参数：{ uname: string, roles?: string[] }
     * 响应：{ uid: number, uname: string, roles: string[], initialPassword: string }
     */
    "/register": {
        method: POST,
        allowCIDR,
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
        needAuth: needAccountAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['password', 'newPassword']),
        preHandle: req => decryptionBodyKeys(req, ['password', 'newPassword']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const currentUid = Number(userInfo?.id);
            const currentUname = String(userInfo?.uname || '').trim();
            if (!Number.isInteger(currentUid) || currentUid <= 0) {
                __throwMessage('Permission denied.', -401, 401);
            }
            const requestedUname = typeof req.body?.uname === 'string' ? req.body.uname.trim() : '';
            if (requestedUname && currentUname && requestedUname !== currentUname) {
                __throwMessage('Forbidden: cannot reset another user password.', -403, 403);
            }
            return resetPasswordByUid(currentUid, req.body.password, req.body.newPassword);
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
        needAuth: authPublic(),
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
     * 校验当前 Token 登录有效性并返回用户基础信息、展示昵称、头像、角色与权限列表
     * 响应：{ uid, uname, nickname, displayName, avatarVersion, avatarUrl, roles, permissions }
     */
    '/checkAuth': {
        method: POST,
        needAuth: true,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            const access = userInfo?.roles
                && userInfo?.permissions
                && userInfo?.displayName !== undefined
                && userInfo?.avatarUrl !== undefined
                ? userInfo
                : await resolveUserAccess(userInfo?.id);
            const uname = access.uname || userInfo?.uname || '';
            const nickname = access.nickname || uname;
            const displayName = access.displayName || nickname;
            return {
                uid: userInfo?.id,
                uname,
                nickname,
                displayName,
                avatarVersion: access.avatarVersion ?? null,
                avatarUrl: access.avatarUrl ?? null,
                roles: access.roles,
                permissions: access.permissions
            };
        }
    },

    /**
     * 当前登录用户自助修改展示昵称（仅限 client-account，不影响登录名、会话或 PAT）
     * 请求体参数：{ nickname: string | null }
     */
    '/account/profile': {
        method: POST,
        needAuth: needAccountAuth,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return updateMyProfile(userInfo?.id, {
                nickname: req.body?.nickname
            });
        }
    },

    /**
     * 当前登录用户上传或更换头像（仅限 client-account，multipart/form-data 字段 avatar，零原生依赖魔数/尺寸校验后落 MinIO）
     * 响应：{ uid, avatarVersion, avatarUrl }
     */
    '/account/avatar': {
        method: POST,
        needAuth: needAccountAuth,
        acceptType: TYPE_MULTIPART,
        bodyLimit: AVATAR_UPLOAD_BODY_LIMIT,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return uploadMyAvatar(userInfo?.id, req.files);
        }
    },

    /**
     * 当前登录用户移除自定义头像并恢复默认首字母占位（仅限 client-account）
     * 响应：{ uid, avatarVersion: null, avatarUrl: null }
     */
    '/account/avatar/delete': {
        method: POST,
        needAuth: needAccountAuth,
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return deleteMyAvatar(userInfo?.id);
        }
    },

    /**
     * 用户头像公开只读静态代理接口（支持 ?v= 缓存穿透与 ETag 304）
     * 路由正则匹配：`/auth/avatar/:uid`
     */
    '/avatar/(\\d+)$': {
        pathRegex: true,
        method: GET,
        ignoreSecret: true,
        needAuth: authPublic(),
        ignoreReturnPrint: true,
        callback: async (/** @type {ApiRequest} */ req, /** @type {ApiResponse} */ res) => {
            const targetUid = req.params?.[0];
            if (__isBlank(targetUid)) {
                __throwMessage('Not Found', -404, 404);
            }
            await streamUserAvatar(targetUid, req, res);
        }
    },

    /**
     * 签发通用一次性短效 Ticket（30 秒 TTL，Redis GETDEL 用完即焚）
     * 适用于浏览器原生 EventSource / WebSocket 握手及 `<a download>` 原生下载/导出场景
     * 请求体参数：{ purpose: 'sse' | 'ws' | 'http-download', target: string, resourceId?: string }
     * 响应：{ ticket, purpose, target, resourceId, expiresIn, expiresAt }
     */
    '/ticket': {
        method: POST,
        needAuth: authAuthenticated(),
        ignoreReturnPrint: true,
        preCheck: req => checkBodyKeysNotBlank(req, ['purpose', 'target']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return issueAuthTicket({
                uid: userInfo?.id,
                uname: userInfo?.uname,
                clientId: userInfo?.clientId,
                deviceId: userInfo?.deviceId,
                purpose: req.body.purpose,
                target: req.body.target,
                resourceId: req.body?.resourceId,
                ip: getRequestRealIp(req)
            });
        }
    },

    /**
     * 当前登录用户的个人角色能力说明与有效权限自省（面向全部已登录用户）
     */
    '/myAccess': {
        method: POST,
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
        needAuth: needUserReadAuth,
        callback: () => getRbacMeta()
    },

    /**
     * 查询全部用户脱敏列表及当前角色分配
     */
    '/admin/listUsers': {
        method: POST,
        allowCIDR,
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
        needAuth: needAdminUserManageAuth,
        ignoreReturnPrint: true,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return resetUserPasswordByAdmin(userInfo?.id, req.body.uid);
        }
    },

    /**
     * 管理员禁用或启用非管理员用户（仅限内网 client-manage 的 admin 调用）
     * 请求体参数：{ uid: number, status: 'active' | 'disabled' }
     */
    '/admin/setUserStatus': {
        method: POST,
        allowCIDR,
        needAuth: needAdminUserManageAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid', 'status']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return setUserStatusByAdmin(userInfo?.id, req.body.uid, req.body.status);
        }
    },

    /**
     * 管理员修改非管理员登录名（强制全端下线，保留原密码与 PAT 密钥）
     * 请求体参数：{ uid: number, newUname: string }
     */
    '/admin/renameUser': {
        method: POST,
        allowCIDR,
        needAuth: needAdminUserManageAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid', 'newUname']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return renameUserByAdmin(userInfo?.id, req.body.uid, req.body.newUname);
        }
    },

    /**
     * 管理员硬删除已禁用的非管理员用户（先清外围业务库再单事务硬删 account 库，永不复用 uid）
     * 请求体参数：{ uid: number, confirmUname: string }
     */
    '/admin/deleteUser': {
        method: POST,
        allowCIDR,
        needAuth: needAdminUserManageAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['uid', 'confirmUname']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const userInfo = req.userInfo || await decodeAuthorization(req);
            return deleteUserByAdmin(userInfo?.id, req.body.uid, req.body.confirmUname);
        }
    }
});
