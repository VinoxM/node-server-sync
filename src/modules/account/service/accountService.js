import crypto from 'node:crypto';
import accountRep from '#modules/account/repository/accountRep.js';
import userRoleRep from '#modules/account/repository/userRoleRep.js';
import {
    USER_STATUS,
    VALID_USER_STATUSES,
    normalizeAndValidateNickname,
    normalizeAndValidateUname,
    parseAvatarMeta,
    resolveDisplayName
} from '#modules/account/constants/accountConst.js';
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
    VALID_USER_ROLES,
    normalizeUserRole
} from '#modules/account/constants/roleConst.js';
import {
    NOTIFICATION_EVENT,
    NOTIFICATION_LEVEL
} from '#modules/notification/constants/notificationConst.js';
import {
    disconnectNotificationStreams,
    pushNotification
} from '#modules/notification/service/notificationService.js';
import {
    hasAllPermissions,
    normalizeRoles,
    resolvePermissionsFromRoles
} from '#modules/account/utils/rbacUtil.js';
import { invalidateUserAccessCache, resolveUserAccess } from './rbacService.js';
import { invalidateApiTokenCacheByUid } from './apiTokenService.js';
import { purgeUserAvatarByLink } from './accountAvatarService.js';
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
    revokeUnifiedClientSessions,
    upsertDeviceBinding
} from './userDeviceService.js';

const accountDbName = 'account';
const CLIENT_PASSWORD_SALT_HEX = Buffer.from('mAou5820.authorization', 'utf8').toString('hex');
const INITIAL_PASSWORD_LENGTH = 12;
const INITIAL_PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const INITIAL_PASSWORD_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const INITIAL_PASSWORD_DIGITS = '23456789';
const INITIAL_PASSWORD_ALL = `${INITIAL_PASSWORD_UPPER}${INITIAL_PASSWORD_LOWER}${INITIAL_PASSWORD_DIGITS}`;

/**
 * 按与全端前端完全一致的加盐 SHA-256 算法计算入库密码哈希
 * @param {string} plainPassword
 * @returns {string}
 */
export function hashClientPassword(plainPassword) {
    return crypto
        .createHash('sha256')
        .update(`${String(plainPassword ?? '')}${CLIENT_PASSWORD_SALT_HEX}`, 'utf8')
        .digest('hex');
}

/**
 * 生成去混淆字符的高熵一次性随机初始密码（保证包含大写字母、小写字母与数字）
 * @param {number} [length=12]
 * @returns {string}
 */
export function generateInitialPassword(length = INITIAL_PASSWORD_LENGTH) {
    const targetLen = Math.max(8, Number(length) || INITIAL_PASSWORD_LENGTH);
    const chars = [
        INITIAL_PASSWORD_UPPER[crypto.randomInt(INITIAL_PASSWORD_UPPER.length)],
        INITIAL_PASSWORD_LOWER[crypto.randomInt(INITIAL_PASSWORD_LOWER.length)],
        INITIAL_PASSWORD_DIGITS[crypto.randomInt(INITIAL_PASSWORD_DIGITS.length)]
    ];
    while (chars.length < targetLen) {
        chars.push(INITIAL_PASSWORD_ALL[crypto.randomInt(INITIAL_PASSWORD_ALL.length)]);
    }
    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

function validateAssignableRoles(rawRoles) {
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

    return normalizeRoles(cleanRoles, { fallbackToDefault: false });
}

/**
 * 注册新用户账户（底层服务接口，兼容既有单元测试；新用户默认仅拥有 ['user'] 基准角色）
 * @param {string} uname - 用户名
 * @param {string} password - 用户密码（客户端加盐 SHA-256 哈希）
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
 * 管理员在后台创建新用户：服务端生成 12 位一次性随机初始密码并按客户端同款算法哈希入库
 * 新用户默认将 nickname 设置为与 uname 一致
 * @param {string} rawUname
 * @param {{ roles?: string[] }} [options]
 * @returns {Promise<{ uid: number, uname: string, nickname: string, displayName: string, roles: string[], initialPassword: string }>}
 */
export async function createAccountByAdmin(rawUname, { roles } = {}) {
    const uname = normalizeAndValidateUname(rawUname);

    const finalRoles = roles !== undefined && roles !== null
        ? validateAssignableRoles(roles)
        : [USER_ROLE.USER];

    const existing = await accountRep.selectByUnameIgnoreCase(uname);
    if (existing) {
        __throwMessage('User already exists.', -1, 400);
    }

    const initialPassword = generateInitialPassword(INITIAL_PASSWORD_LENGTH);
    const passwordHash = hashClientPassword(initialPassword);
    const rows = await accountRep.insertOne(uname, passwordHash, uname);
    if (rows !== 1) {
        __throwMessage('User already exists.', -1, 400);
    }

    const created = await accountRep.selectByUname(uname);
    const uid = Number(created?.id);
    if (!Number.isInteger(uid) || uid <= 0) {
        __throwMessage('Failed to load created user.', -1, 500);
    }

    await __sqliteDB.getTransactionDB(async (tx) => {
        await userRoleRep.replaceRolesInTx(uid, finalRoles, tx);
    }, null, accountDbName);

    invalidateUserAccessCache(uid);
    const resolved = resolvePermissionsFromRoles(finalRoles);
    const nickname = resolveDisplayName(created.nickname, created.uname);

    return {
        uid,
        uname: created.uname,
        nickname,
        displayName: nickname,
        roles: resolved.roles,
        initialPassword
    };
}

/**
 * 管理员重置非管理员用户密码：生成 12 位一次性随机临时密码、强制清空目标用户全端会话
 * 严禁管理员通过此接口重置本人或其他管理员密码
 * @param {number} operatorUid - 当前操作管理员 UID
 * @param {number} targetUid - 目标非管理员用户 UID
 * @returns {Promise<{ uid: number, uname: string, temporaryPassword: string }>}
 */
export async function resetUserPasswordByAdmin(operatorUid, targetUid) {
    const uid = Number(targetUid);
    if (!Number.isInteger(uid) || uid <= 0) {
        __throwMessage('Valid uid is required.', -1, 400);
    }
    if (Number(operatorUid) === uid) {
        __throwMessage('Forbidden: cannot reset your own password via admin endpoint.', -403, 403);
    }

    const user = await accountRep.selectById(uid);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }

    // 实时读取数据库角色，严禁重置任何 admin 角色用户密码
    const dbRoles = await userRoleRep.selectRolesByUid(uid);
    const normalizedRoles = normalizeRoles(dbRoles);
    if (normalizedRoles.includes(USER_ROLE.ADMIN)) {
        __throwMessage('Forbidden: cannot reset password of an admin user.', -403, 403);
    }

    // 仅允许对激活态用户重置密码（已禁用账号无法登录，需先启用）
    if ((user.status || USER_STATUS.ACTIVE) !== USER_STATUS.ACTIVE) {
        __throwMessage('Cannot reset password for a disabled user.', -1, 400);
    }

    const temporaryPassword = generateInitialPassword(INITIAL_PASSWORD_LENGTH);
    const passwordHash = hashClientPassword(temporaryPassword);
    const rows = await accountRep.updatePasswordById(uid, passwordHash);
    if (rows !== 1) {
        __throwMessage('Update password error.', -1, 500);
    }

    await deleteTokenByUid(uid);
    await clearAllDeviceTokensForUid(uid);
    disconnectNotificationStreams({ uid });

    __log?.info?.('[AccountAdmin] Admin reset non-admin user password', {
        operatorUid: Number(operatorUid) || null,
        targetUid: uid,
        targetUname: user.uname
    });

    return {
        uid,
        uname: user.uname,
        temporaryPassword
    };
}

/**
 * 按 uid 重置/修改用户密码（解耦 uname，避免改名后旧会话改密失败）
 * @param {number} uid
 * @param {string} password - 原密码密文
 * @param {string} newPassword - 新密码密文
 * @returns {Promise<void>}
 */
export async function resetPasswordByUid(uid, password, newPassword) {
    const numUid = Number(uid);
    if (!Number.isInteger(numUid) || numUid <= 0) {
        __throwMessage('Permission denied.', -401, 401);
    }
    const user = await accountRep.selectByIdWithPassword(numUid);
    if (!user || user.password !== password) {
        __throwMessage('Password incorrect.', -1);
    }
    if (password === newPassword) {
        __throwMessage('The new password cannot be the same as the old password.', -1);
    }
    const rows = await accountRep.updatePasswordById(user.id, newPassword);
    if (rows === 0) {
        __throwMessage('Update password error.', -1);
    } else {
        await deleteTokenByUid(user.id);
        await clearAllDeviceTokensForUid(user.id);
        disconnectNotificationStreams({ uid: user.id });
    }
}

/**
 * 重置/修改用户密码（兼容旧按 uname 签名）
 * @param {string} uname - 用户名
 * @param {string} password - 原密码密文
 * @param {string} newPassword - 新密码密文
 * @returns {Promise<void>}
 * @throws {object} 当原密码不正确、新旧密码相同或更新失败时抛出错误消息
 */
export async function resetPassword(uname, password, newPassword) {
    const user = await accountRep.selectByUname(uname);
    if (!user) {
        __throwMessage('Password incorrect.', -1);
    }
    return resetPasswordByUid(user.id, password, newPassword);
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
    if (userInfo.status && userInfo.status !== USER_STATUS.ACTIVE) {
        __throwMessage('Account is disabled.', -403, 403);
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

    const nickname = resolveDisplayName(user.nickname, user.uname);
    return {
        uid: user.id,
        uname: user.uname,
        nickname,
        displayName: nickname,
        avatarVersion: access.avatarVersion,
        avatarUrl: access.avatarUrl,
        status: user.status || USER_STATUS.ACTIVE,
        client_id: clientId || '',
        roles,
        permissions,
        has_wildcard: access.hasWildcard
    };
}

/**
 * 当前已登录用户自助修改展示昵称（仅更新 nickname，不影响登录名、会话或 PAT）
 * @param {number} uid
 * @param {{ nickname?: string|null }} [payload={}]
 * @returns {Promise<{ uid: number, uname: string, nickname: string, displayName: string }>}
 */
export async function updateMyProfile(uid, payload = {}) {
    const numUid = Number(uid);
    if (!Number.isInteger(numUid) || numUid <= 0) {
        __throwMessage('Permission denied.', -401, 401);
    }
    const user = await accountRep.selectById(numUid);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }
    const nextNickname = normalizeAndValidateNickname(payload?.nickname, user.uname);
    const rows = await accountRep.updateNicknameById(numUid, nextNickname);
    if (rows === 0) {
        __throwMessage('Failed to update profile.', -1, 500);
    }
    invalidateUserAccessCache(numUid);
    return {
        uid: user.id,
        uname: user.uname,
        nickname: nextNickname,
        displayName: resolveDisplayName(nextNickname, user.uname)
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
    if (options?.uid) {
        disconnectNotificationStreams({
            uid: options.uid,
            clientId: options.clientId || undefined,
            deviceId: options.deviceId || undefined
        });
    }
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
 * 启动期管理员角色幂等同步 + 扫描未知/失效角色记录并发送系统告警通知（只告警不自动删库）
 * @param {{ notify?: (payload: object, createBy?: string) => Promise<any> | any }} [options={}]
 * @returns {Promise<{ granted: string[], adminCount: number, unknownRoles: Array<{ role: string, count: number, uids: number[] }> }>}
 */
export async function bootstrapAccountRoles({ notify } = {}) {
    const rawAdminUsers = __env?.get?.('auth.adminUsers', []);
    const adminUnames = Array.isArray(rawAdminUsers)
        ? rawAdminUsers.map((u) => String(u || '').trim()).filter(Boolean)
        : (typeof rawAdminUsers === 'string'
            ? rawAdminUsers.split(',').map((u) => u.trim()).filter(Boolean)
            : []);

    const granted = [];
    const existingAdminCount = await userRoleRep.countByRole(USER_ROLE.ADMIN);
    // 仅在首次冷启动系统尚无管理员时按 auth.adminUsers 授予初始管理员，避免旧管理员改名/硬删释放用户名后重启误提权
    if (existingAdminCount === 0 && adminUnames.length > 0) {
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

    // 扫描 user_roles 中不在 VALID_USER_ROLES 白名单里的孤儿/未知角色记录（只告警不删库）
    const allRoleRows = await userRoleRep.selectAllUserRoles();
    const unknownMap = new Map();
    for (const row of allRoleRows) {
        const roleName = String(row?.role ?? '').trim();
        if (!roleName || !VALID_USER_ROLES.includes(roleName)) {
            const key = roleName || '(empty)';
            if (!unknownMap.has(key)) {
                unknownMap.set(key, new Set());
            }
            const uidNum = Number(row?.uid);
            if (Number.isInteger(uidNum) && uidNum > 0) {
                unknownMap.get(key).add(uidNum);
            }
        }
    }

    const unknownRoles = Array.from(unknownMap.entries())
        .map(([role, uidSet]) => ({
            role,
            count: uidSet.size,
            uids: Array.from(uidSet).sort((a, b) => a - b)
        }))
        .sort((a, b) => a.role.localeCompare(b.role));

    if (unknownRoles.length > 0) {
        const summaryText = unknownRoles.map((item) => `${item.role} (${item.count}人)`).join('、');
        __log?.warn?.(`[AccountRBAC] Detected unknown role(s) in user_roles: ${summaryText}`);

        const notifier = typeof notify === 'function' ? notify : pushNotification;
        try {
            await Promise.resolve(notifier({
                event: NOTIFICATION_EVENT.SYSTEM_CONFIG,
                title: '账号系统检测到未知角色记录',
                message: `检测到未在代码中声明的历史角色：${summaryText}。运行时已自动过滤并回落为默认权限，请核查 roleConst.js 或在管理后台重新保存对应用户角色以清理残留。`,
                extra: {
                    action: 'unknown-roles-detected',
                    level: NOTIFICATION_LEVEL.WARN,
                    component: 'account-rbac',
                    unknownRoles: unknownRoles.map(({ role, count }) => ({ role, count }))
                }
            }, 'AccountRBAC'));
        } catch (err) {
            __log?.warn?.('[AccountRBAC] Failed to push unknown roles warning notification:', err?.message || err);
        }
    }

    return { granted, adminCount, unknownRoles };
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
        users: users.map((u) => {
            const nickname = resolveDisplayName(u.nickname, u.uname);
            const avatarMeta = parseAvatarMeta(u.id, u.avatarMinioLink);
            return {
                id: u.id,
                uname: u.uname,
                nickname,
                displayName: nickname,
                avatarVersion: avatarMeta.avatarVersion,
                avatarUrl: avatarMeta.avatarUrl,
                status: u.status || USER_STATUS.ACTIVE,
                disabledAt: u.disabledAt || null,
                roles: normalizeRoles(rolesMap.get(Number(u.id))),
                create_time: u.createTime,
                update_time: u.updateTime
            };
        })
    };
}

/**
 * 校验管理员对目标非管理员用户的操作权限（禁止操作自己、目标不存在 404、实时查库禁止操作 admin）
 * @param {number} operatorUid
 * @param {number} targetUid
 * @param {string} actionLabel
 */
async function assertAdminTargetNonAdmin(operatorUid, targetUid, actionLabel) {
    const opUid = Number(operatorUid);
    const uid = Number(targetUid);
    if (!Number.isInteger(opUid) || opUid <= 0) {
        __throwMessage('Permission denied.', -401, 401);
    }
    if (!Number.isInteger(uid) || uid <= 0) {
        __throwMessage('Valid uid is required.', -1, 400);
    }
    if (opUid === uid) {
        __throwMessage(`Forbidden: cannot ${actionLabel} your own account via admin endpoint.`, -403, 403);
    }
    const user = await accountRep.selectById(uid);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }
    const targetRoles = normalizeRoles(await userRoleRep.selectRolesByUid(uid));
    if (targetRoles.includes(USER_ROLE.ADMIN)) {
        __throwMessage(`Forbidden: cannot ${actionLabel} an admin account.`, -403, 403);
    }
    return { opUid, uid, user };
}

/**
 * 管理员禁用或启用非管理员用户
 * 禁用时：强踢全端会话、清空设备 Token、断开 SSE、失效 RBAC/PAT 缓存（PAT 禁用期间失效，恢复启用自动恢复）
 * @param {number} operatorUid
 * @param {number} targetUid
 * @param {string} rawStatus
 */
export async function setUserStatusByAdmin(operatorUid, targetUid, rawStatus) {
    const nextStatus = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
    if (!VALID_USER_STATUSES.includes(nextStatus)) {
        __throwMessage('Invalid status (must be active or disabled).', -1, 400);
    }

    const { opUid, uid, user } = await assertAdminTargetNonAdmin(operatorUid, targetUid, 'change status of');
    const disabledAt = nextStatus === USER_STATUS.DISABLED ? new Date() : null;

    const rows = await accountRep.updateStatusById(uid, nextStatus, disabledAt);
    if (rows === 0) {
        __throwMessage('Failed to update user status.', -1, 500);
    }

    invalidateUserAccessCache(uid);
    invalidateApiTokenCacheByUid(uid);

    if (nextStatus === USER_STATUS.DISABLED) {
        await deleteTokenByUid(uid);
        await clearAllDeviceTokensForUid(uid);
        disconnectNotificationStreams({ uid });
    }

    __log?.info?.('[AccountAudit] Admin updated user status:', {
        operatorUid: opUid,
        targetUid: uid,
        targetUname: user.uname,
        status: nextStatus
    });

    const nickname = resolveDisplayName(user.nickname, user.uname);
    return {
        uid,
        uname: user.uname,
        nickname,
        displayName: nickname,
        status: nextStatus,
        disabledAt: disabledAt ? disabledAt.toISOString() : null
    };
}

/**
 * 管理员修改非管理员登录名：
 * - 强制全端客户端下线、清空设备 Token、断开 SSE；
 * - 显式保留原密码与已签发的 API 密钥 (PAT)；
 * - 若原 nickname 仍等于旧登录名（未自定义过昵称），则同步更新为新登录名。
 * @param {number} operatorUid
 * @param {number} targetUid
 * @param {string} rawNewUname
 */
export async function renameUserByAdmin(operatorUid, targetUid, rawNewUname) {
    const newUname = normalizeAndValidateUname(rawNewUname);
    const { opUid, uid, user } = await assertAdminTargetNonAdmin(operatorUid, targetUid, 'rename');

    // 仅允许对激活态用户修改登录名（已禁用账号需先启用）
    if ((user.status || USER_STATUS.ACTIVE) !== USER_STATUS.ACTIVE) {
        __throwMessage('Cannot rename a disabled user.', -1, 400);
    }

    const conflict = await accountRep.selectByUnameIgnoreCase(newUname, uid);
    if (conflict) {
        __throwMessage('Username already exists.', -1, 409);
    }

    const oldUname = user.uname;
    const currentNick = typeof user.nickname === 'string' ? user.nickname.trim() : '';
    const shouldSyncNickname = !currentNick || currentNick === oldUname;

    if (oldUname !== newUname) {
        const rows = await accountRep.updateUnameById(uid, newUname, { syncNickname: shouldSyncNickname });
        if (rows === 0) {
            __throwMessage('Failed to rename user.', -1, 500);
        }

        // 强制各客户端下线，保留原密码与 PAT 密钥
        await deleteTokenByUid(uid);
        await clearAllDeviceTokensForUid(uid);
        invalidateUserAccessCache(uid);
        disconnectNotificationStreams({ uid });

        __log?.info?.('[AccountAudit] Admin renamed user:', {
            operatorUid: opUid,
            targetUid: uid,
            oldUname,
            newUname,
            syncNickname: shouldSyncNickname
        });
    }

    const finalNickname = shouldSyncNickname ? newUname : resolveDisplayName(currentNick, newUname);
    return {
        uid,
        oldUname,
        uname: newUname,
        nickname: finalNickname,
        displayName: resolveDisplayName(finalNickname, newUname)
    };
}

const isSqliteDbConfigured = (dbName) => {
    const sqliteCfg = __env?.get?.('sqlite', null);
    return Boolean(sqliteCfg?.db && Object.prototype.hasOwnProperty.call(sqliteCfg.db, dbName));
};

const MAGIC_BOOK_USER_TABLES = Object.freeze([
    'sync_profiles',
    'sync_documents',
    'sync_changelog',
    'vault_meta',
    'vault_entries',
    'vault_audit',
    'todo_tabs',
    'todo_items'
]);

/**
 * 管理员硬删除非管理员用户（要求先禁用 + 精确核对 confirmUname）：
 * Fail-Safe 顺序：1. 断连凭证 → 2. 幂等清外围 3 库（magic_book/media/socket，严禁碰 kuro）→ 3. account 单事务硬删
 * @param {number} operatorUid
 * @param {number} targetUid
 * @param {string} rawConfirmUname
 */
export async function deleteUserByAdmin(operatorUid, targetUid, rawConfirmUname) {
    const { opUid, uid, user } = await assertAdminTargetNonAdmin(operatorUid, targetUid, 'delete');

    const currentStatus = user.status || USER_STATUS.ACTIVE;
    if (currentStatus !== USER_STATUS.DISABLED) {
        __throwMessage('User must be disabled before permanent deletion.', -1, 400);
    }

    const confirmUname = typeof rawConfirmUname === 'string' ? rawConfirmUname.trim() : '';
    if (!confirmUname || confirmUname !== user.uname) {
        __throwMessage('Confirmation username does not match.', -1, 400);
    }

    // Step 1: 彻底切断所有在线会话、设备 Token 与 SSE 流
    await deleteTokenByUid(uid);
    await clearAllDeviceTokensForUid(uid);
    disconnectNotificationStreams({ uid });
    invalidateUserAccessCache(uid);
    invalidateApiTokenCacheByUid(uid);

    // Step 2: 先幂等清理 4 个外部业务库及 MinIO 头像对象（严禁触碰 kuro 库）
    const purged = {
        magicBook: 0,
        mediaFavorites: 0,
        animeFavorites: 0,
        userNotifications: 0,
        accountAux: 0,
        avatarDeleted: false
    };

    if (user.avatarMinioLink) {
        purged.avatarDeleted = await purgeUserAvatarByLink(user.avatarMinioLink);
    }

    if (isSqliteDbConfigured('magic_book')) {
        await __sqliteDB.getTransactionDB(async (tx) => {
            for (const table of MAGIC_BOOK_USER_TABLES) {
                const res = await tx.delete(`DELETE FROM ${table} WHERE uid = ?`, [uid]);
                purged.magicBook += Number(res?.rows || 0);
            }
        }, null, 'magic_book');
    }

    if (isSqliteDbConfigured('media')) {
        const res = await __sqliteDB.delete(`DELETE FROM favorites WHERE user_id = ?`, [uid], null, 'media');
        purged.mediaFavorites = Number(res?.rows || 0);
    }

    if (isSqliteDbConfigured('anime')) {
        const res = await __sqliteDB.delete(`DELETE FROM user_rss_favorites WHERE uid = ?`, [uid], null, 'anime');
        purged.animeFavorites = Number(res?.rows || 0);
    }

    if (isSqliteDbConfigured('socket')) {
        const res = await __sqliteDB.delete(
            `DELETE FROM channel_notification WHERE scope_type = 'user' AND scope_value = ?`,
            [String(uid)],
            null,
            'socket'
        );
        purged.userNotifications = Number(res?.rows || 0);
    }

    // Step 3: 最后在 account 库单事务硬删除所有附属表与主表 auth_user
    await __sqliteDB.getTransactionDB(async (tx) => {
        const r1 = await tx.delete(`DELETE FROM user_roles WHERE uid = ?`, [uid]);
        const r2 = await tx.delete(`DELETE FROM user_devices WHERE uid = ?`, [uid]);
        const r3 = await tx.delete(`DELETE FROM user_api_tokens WHERE uid = ?`, [uid]);
        purged.accountAux = Number(r1?.rows || 0) + Number(r2?.rows || 0) + Number(r3?.rows || 0);
        await accountRep.deleteById(uid, tx);
    }, null, accountDbName);

    // Step 4: 收尾清空缓存并记录审计日志
    invalidateUserAccessCache(uid);
    invalidateApiTokenCacheByUid(uid);

    __log?.info?.('[AccountAudit] Admin permanently deleted user:', {
        operatorUid: opUid,
        deletedUid: uid,
        deletedUname: user.uname,
        purged
    });

    return {
        deleted: true,
        uid,
        uname: user.uname,
        purged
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
    const finalRoles = validateAssignableRoles(rawRoles);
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
    for (const [clientId, requiredPerms] of Object.entries(CLIENT_REQUIRED_PERMISSIONS)) {
        const hadAccess = hasAllPermissions(previousAccess.permissions, requiredPerms);
        const stillHasAccess = hasAllPermissions(resolved.permissions, requiredPerms);
        if (hadAccess && !stillHasAccess) {
            await revokeUnifiedClientSessions(uid, clientId, {
                keepCurrent: false,
                removeDevices: false
            }).catch((err) => {
                __log?.warn?.(`[AccountRBAC] Failed to revoke ${clientId} sessions after role downgrade:`, err?.message || err);
            });
        }
    }

    return {
        uid,
        uname: user.uname,
        roles: resolved.roles,
        permissions: resolved.permissions
    };
}

export { resolveUserAccess, invalidateUserAccessCache };
