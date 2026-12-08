import accountRep from '#modules/account/repository/accountRep.js';
import userRoleRep from '#modules/account/repository/userRoleRep.js';
import {
    CLIENT_REQUIRED_PERMISSIONS,
    PERMISSION,
    PERMISSION_DEFINITIONS,
    PERMISSION_MAP
} from '#modules/account/constants/permissionConst.js';
import {
    USER_ROLE,
    USER_ROLE_DEFINITIONS,
    USER_ROLE_MAP,
    normalizeUserRole
} from '#modules/account/constants/roleConst.js';
import {
    hasAllPermissions,
    normalizeRoles,
    resolvePermissionsFromRoles
} from '#modules/account/utils/rbacUtil.js';
import { invalidateUserAccessCache, resolveUserAccess } from './rbacService.js';
import { invalidateApiTokenCacheByUid } from './apiTokenService.js';
import {
    createToken,
    deleteToken,
    deleteTokenByUid,
    encryptData,
    isStrictDeviceBinding
} from '#modules/authorization/authorizationService.js';
import { isValidDeviceId } from '#utils/requestUtil.js';
import {
    clearAllDeviceTokensForUid,
    handleSessionRevoked,
    revokePreviousDeviceToken,
    upsertDeviceBinding
} from './userDeviceService.js';

const accountDbName = 'account';

/**
 * 注册新用户账户（新用户默认仅拥有 ['user'] 基准角色）
 * @param {string} uname - 用户名
 * @param {string} password - 用户密码（加密后的密文）
 * @returns {Promise<void>}
 * @throws {object} 当用户名已存在或插入失败时抛出错误消息
 */
export async function registerAccount(uname, password) {
    const b = await accountRep.userExists(uname);
    if (!b) {
        const rows = await accountRep.insertOne(uname, password);
        if (rows === 1) {
            return;
        }
    }
    __throwMessage('User already exists.', -1);
}

/**
 * 重置/修改用户密码
 * @param {string} uname - 用户名
 * @param {string} password - 原密码密文
 * @param {string} newPassword - 新密码密文
 * @returns {Promise<void>}
 * @throws {object} 当原密码不正确、新旧密码相同或更新失败时抛出错误消息
 */
export async function resetPassword(uname, password, newPassword) {
    const user = await accountRep.selectByUname(uname);
    if (!user || user.password !== password) {
        __throwMessage('Password incorrect.', -1);
    }
    if (password === newPassword) {
        __throwMessage('The new password cannot be the same as the old password.', -1);
    }
    const rows = await accountRep.updatePasswordByUname(uname, newPassword);
    if (rows === 0) {
        __throwMessage('Update password error.', -1);
    } else {
        await deleteTokenByUid(user.id);
        await clearAllDeviceTokensForUid(user.id);
    }
}

/**
 * 用户登录认证（叠加特权客户端基线权限门禁 + 可选/强制 device-id 绑定）
 * @param {string} uname - 用户名
 * @param {string} password - 密码密文
 * @param {string} clientId - 客户端标识 ID
 * @param {{
 *   loginIp?: string,
 *   userAgent?: string,
 *   deviceId?: string,
 *   deviceName?: string,
 *   platform?: string
 * }} [loginMeta={}] - 登录来源与设备元信息
 * @returns {Promise<string>} AES 加密后的 Token 凭证密文
 * @throws {object} 当用户不存在、密码错误、设备头非法或权限不足时抛出错误消息
 */
export async function userLogin(uname, password, clientId, loginMeta = {}) {
    const rawDeviceId = typeof loginMeta?.deviceId === 'string' ? loginMeta.deviceId.trim() : '';
    if (rawDeviceId && !isValidDeviceId(rawDeviceId)) {
        __throwMessage('Invalid device-id header format.', -1, 400);
    }
    if (!rawDeviceId && isStrictDeviceBinding(clientId)) {
        __throwMessage('Missing required header: device-id.', -1, 400);
    }

    const userInfo = await accountRep.selectByUname(uname);
    if (!userInfo) {
        __throwMessage('User not exists.', -1);
    }
    if (userInfo?.password !== password) {
        __throwMessage('Password incorrect.', -1);
    }

    const access = await resolveUserAccess(userInfo.id);
    const requiredPerms = CLIENT_REQUIRED_PERMISSIONS[clientId];
    if (requiredPerms && !hasAllPermissions(access.permissions, requiredPerms)) {
        __throwMessage('Permission denied: insufficient permissions for this client.', -403, 403);
    }

    const cleanIp = typeof loginMeta?.loginIp === 'string' && loginMeta.loginIp !== 'Unknown'
        ? loginMeta.loginIp.trim().slice(0, 64)
        : null;
    const cleanUa = typeof loginMeta?.userAgent === 'string' && loginMeta.userAgent.trim()
        ? loginMeta.userAgent.trim().slice(0, 160)
        : null;

    if (rawDeviceId) {
        // 同一设备重复登录时先回收旧 Token，避免占满 maxTokenStore 误挤掉同端其他设备
        await revokePreviousDeviceToken(userInfo.id, clientId, rawDeviceId);
    }

    const tokenHash = await createToken({
        id: userInfo.id,
        uname: userInfo.uname,
        roles: access.roles,
        clientId,
        ...(rawDeviceId ? { deviceId: rawDeviceId } : {}),
        ...(cleanIp ? { loginIp: cleanIp } : {}),
        ...(cleanUa ? { userAgent: cleanUa } : {})
    });

    if (rawDeviceId) {
        await upsertDeviceBinding({
            uid: userInfo.id,
            clientId,
            deviceId: rawDeviceId,
            deviceName: loginMeta?.deviceName,
            platform: loginMeta?.platform,
            tokenHash,
            loginIp: cleanIp,
            userAgent: cleanUa
        });
    }

    return encryptData(tokenHash);
}

/**
 * 个人权限与角色自省（面向所有已登录用户，展示自身持有的角色说明与有效权限）
 * @param {number} uid
 * @param {string} [clientId='']
 */
export async function getMyAccess(uid, clientId = '') {
    const [user, access] = await Promise.all([
        accountRep.selectById(uid),
        resolveUserAccess(uid)
    ]);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }

    const roles = access.roles
        .map((roleName) => USER_ROLE_MAP[roleName])
        .filter(Boolean)
        .map((def) => ({
            role: def.role,
            label: def.label,
            description: def.description,
            capabilities: [...def.capabilities]
        }));

    const permissions = access.permissions
        .filter((code) => code !== PERMISSION.ALL && Boolean(PERMISSION_MAP[code]))
        .map((code) => {
            const def = PERMISSION_MAP[code];
            return {
                code: def.code,
                group: def.group,
                label: def.label,
                description: def.description,
                patIssuable: Boolean(def.patIssuable)
            };
        });

    return {
        uid: user.id,
        uname: user.uname,
        client_id: clientId || '',
        roles,
        permissions,
        has_wildcard: access.hasWildcard
    };
}

/**
 * 用户退出登录（销毁当前 Token 凭证并同步清理设备绑定）
 * @param {string} hash - 当前 Token 哈希
 * @param {{ uid?: number, clientId?: string, deviceId?: string, removeDevice?: boolean }} [options={}]
 * @returns {Promise<void>}
 */
export async function userLogout(hash, options = {}) {
    await deleteToken(hash);
    await handleSessionRevoked(options?.uid, hash, {
        clientId: options?.clientId || null,
        deviceId: options?.deviceId || null,
        removeDevice: Boolean(options?.removeDevice)
    });
}

/**
 * 根据用户名和密码凭据获取用户基础信息
 * @param {string} uname - 用户名
 * @param {string} password - 密码密文
 * @returns {Promise<{ id: number, uname: string }|null>} 用户对象
 */
export async function getUserByUnameAndPwd(uname, password) {
    return accountRep.selectByUnameAndPassword(uname, password);
}

/**
 * 启动期管理员角色幂等同步（读取 `auth.adminUsers`，只增不删，避免升级锁死）
 * @returns {Promise<{ granted: string[], adminCount: number }>}
 */
export async function bootstrapAccountRoles() {
    const rawAdminUsers = __env?.get?.('auth.adminUsers', []);
    const adminUnames = Array.isArray(rawAdminUsers)
        ? rawAdminUsers.map((u) => String(u || '').trim()).filter(Boolean)
        : (typeof rawAdminUsers === 'string'
            ? rawAdminUsers.split(',').map((u) => u.trim()).filter(Boolean)
            : []);

    const granted = [];
    if (adminUnames.length > 0) {
        const matchedUsers = await accountRep.selectIdsByUnames(adminUnames);
        for (const user of matchedUsers) {
            const added = await userRoleRep.grantRoleIfAbsent(user.id, USER_ROLE.ADMIN);
            if (added > 0) {
                invalidateUserAccessCache(user.id);
                granted.push(user.uname);
            }
        }
        if (granted.length > 0) {
            __log?.info?.(`[AccountRBAC] Bootstrapped admin role for user(s): ${granted.join(', ')}`);
        }
    }

    const adminCount = await userRoleRep.countByRole(USER_ROLE.ADMIN);
    if (adminCount === 0) {
        __log?.warn?.('[AccountRBAC] No admin user configured in user_roles. Set auth.adminUsers in config to grant admin access.');
    }

    return { granted, adminCount };
}

/**
 * 获取全站 RBAC 角色套餐与权限点元数据（供 node-manage 用户角色管理页动态渲染，零硬编码）
 */
export function getRbacMeta() {
    const roles = [...USER_ROLE_DEFINITIONS]
        .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
        .map((def) => ({
            role: def.role,
            label: def.label,
            description: def.description,
            capabilities: [...def.capabilities],
            permissions: [...def.permissions],
            assignable: Boolean(def.assignable),
            isDefault: Boolean(def.isDefault),
            order: def.order
        }));

    const permissions = PERMISSION_DEFINITIONS.map((def) => ({
        code: def.code,
        group: def.group,
        label: def.label,
        description: def.description,
        implies: [...def.implies],
        patIssuable: Boolean(def.patIssuable)
    }));

    return { roles, permissions };
}

/**
 * 列出全部用户脱敏信息及其当前角色列表（供管理后台使用，绝不返回密码）
 */
export async function listUsersWithRoles() {
    const [users, roleRows] = await Promise.all([
        accountRep.selectAllSafe(),
        userRoleRep.selectAllUserRoles()
    ]);

    const rolesMap = new Map();
    for (const row of roleRows) {
        const uid = Number(row.uid);
        if (!rolesMap.has(uid)) {
            rolesMap.set(uid, []);
        }
        rolesMap.get(uid).push(row.role);
    }

    return {
        users: users.map((u) => ({
            id: u.id,
            uname: u.uname,
            roles: normalizeRoles(rolesMap.get(Number(u.id))),
            create_time: u.createTime,
            update_time: u.updateTime
        }))
    };
}

/**
 * 更新指定用户的角色集合（单事务替换 + 防删除最后一名 admin + 缓存与高权限会话即时回收）
 * @param {number} targetUid
 * @param {string[]} rawRoles
 */
export async function updateUserRoles(targetUid, rawRoles) {
    const uid = Number(targetUid);
    if (!Number.isInteger(uid) || uid <= 0) {
        __throwMessage('Valid uid is required.', -1, 400);
    }
    if (!Array.isArray(rawRoles) || rawRoles.length === 0) {
        __throwMessage('At least one valid role is required.', -1, 400);
    }

    const cleanRoles = [];
    const seen = new Set();
    for (const item of rawRoles) {
        const normalized = normalizeUserRole(item);
        if (!normalized) {
            __throwMessage(`Unsupported role: ${String(item)}`, -1, 400);
        }
        if (!USER_ROLE_MAP[normalized]?.assignable) {
            __throwMessage(`Role is not assignable: ${normalized}`, -1, 400);
        }
        if (!seen.has(normalized)) {
            seen.add(normalized);
            cleanRoles.push(normalized);
        }
    }

    const finalRoles = normalizeRoles(cleanRoles, { fallbackToDefault: false });
    const user = await accountRep.selectById(uid);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }

    const previousAccess = await resolveUserAccess(uid);

    await __sqliteDB.getTransactionDB(async (tx) => {
        if (!finalRoles.includes(USER_ROLE.ADMIN)) {
            const otherAdmins = await userRoleRep.countOtherUsersByRole(USER_ROLE.ADMIN, uid, tx);
            if (otherAdmins === 0) {
                const currentRoles = await userRoleRep.selectRolesByUid(uid, tx);
                if (currentRoles.includes(USER_ROLE.ADMIN)) {
                    __throwMessage('Cannot remove admin role from the last admin user.', -1, 400);
                }
            }
        }
        await userRoleRep.replaceRolesInTx(uid, finalRoles, tx);
    }, null, accountDbName);

    invalidateUserAccessCache(uid);
    invalidateApiTokenCacheByUid(uid);

    const resolved = resolvePermissionsFromRoles(finalRoles);
    const lostManageAccess = hasAllPermissions(previousAccess.permissions, PERMISSION.MANAGE_ACCESS)
        && !hasAllPermissions(resolved.permissions, PERMISSION.MANAGE_ACCESS);

    if (lostManageAccess) {
        await Promise.resolve(deleteTokenByUid(uid)).catch((err) => {
            __log?.warn?.('[AccountRBAC] Failed to revoke Redis tokens after role downgrade:', err?.message || err);
        });
    }

    return {
        uid,
        uname: user.uname,
        roles: resolved.roles,
        permissions: resolved.permissions
    };
}

export { resolveUserAccess, invalidateUserAccessCache };
