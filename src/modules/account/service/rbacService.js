import accountRep from '../repository/accountRep.js';
import userRoleRep from '../repository/userRoleRep.js';
import { parseAvatarMeta, resolveDisplayName, USER_STATUS } from '../constants/accountConst.js';
import { USER_ROLE } from '../constants/roleConst.js';
import { resolvePermissionsFromRoles } from '../utils/rbacUtil.js';

/** 用户账号状态与角色权限短缓存 TTL (30s，角色/状态/资料变更时即时失效) */
const USER_ACCESS_CACHE_TTL_MS = 30 * 1000;

/**
 * @typedef {{
 *   uid: number,
 *   exists: boolean,
 *   status: string,
 *   isActive: boolean,
 *   uname: string,
 *   nickname: string,
 *   displayName: string,
 *   avatarMinioLink: string|null,
 *   avatarVersion: string|null,
 *   avatarMime: string|null,
 *   avatarUrl: string|null,
 *   roles: string[],
 *   permissions: string[],
 *   hasWildcard: boolean,
 *   isAdmin: boolean
 * }} ResolvedUserAccess
 */

/** @type {Map<number, { value: ResolvedUserAccess, expiresAt: number }>} */
const userAccessCache = new Map();

/**
 * 解析指定用户当前实时的账号存在性、启用状态、展示资料、角色列表与有效权限集合（带 30s 短缓存）
 * 存量有效用户在 user_roles 中无记录时默认拥有 ['user'] 基准角色；
 * 已硬删除用户返回 exists=false, isActive=false；已禁用用户返回 exists=true, isActive=false。
 * @param {number} uid
 * @returns {Promise<ResolvedUserAccess>}
 */
export async function resolveUserAccess(uid) {
    const numUid = Number(uid);
    if (!Number.isFinite(numUid) || numUid <= 0) {
        return {
            uid: numUid || 0,
            exists: false,
            status: 'deleted',
            isActive: false,
            uname: '',
            nickname: '',
            displayName: '',
            avatarMinioLink: null,
            avatarVersion: null,
            avatarMime: null,
            avatarUrl: null,
            roles: [],
            permissions: [],
            hasWildcard: false,
            isAdmin: false
        };
    }

    const now = Date.now();
    const cached = userAccessCache.get(numUid);
    if (cached && cached.expiresAt > now) {
        return {
            ...cached.value,
            roles: [...cached.value.roles],
            permissions: [...cached.value.permissions]
        };
    }

    const [user, dbRoles] = await Promise.all([
        accountRep.selectById(numUid),
        userRoleRep.selectRolesByUid(numUid)
    ]);

    if (!user) {
        const missing = {
            uid: numUid,
            exists: false,
            status: 'deleted',
            isActive: false,
            uname: '',
            nickname: '',
            displayName: '',
            avatarMinioLink: null,
            avatarVersion: null,
            avatarMime: null,
            avatarUrl: null,
            roles: [],
            permissions: [],
            hasWildcard: false,
            isAdmin: false
        };
        userAccessCache.set(numUid, {
            value: missing,
            expiresAt: now + USER_ACCESS_CACHE_TTL_MS
        });
        return {
            ...missing,
            roles: [],
            permissions: []
        };
    }

    const status = user.status || USER_STATUS.ACTIVE;
    const isActive = status === USER_STATUS.ACTIVE;
    const uname = String(user.uname || '').trim();
    const nickname = resolveDisplayName(user.nickname, uname);
    const displayName = resolveDisplayName(nickname, uname);
    const avatarMeta = parseAvatarMeta(numUid, user.avatarMinioLink);
    const resolved = resolvePermissionsFromRoles(dbRoles);

    const value = {
        uid: numUid,
        exists: true,
        status,
        isActive,
        uname,
        nickname,
        displayName,
        avatarMinioLink: avatarMeta.avatarMinioLink,
        avatarVersion: avatarMeta.avatarVersion,
        avatarMime: avatarMeta.avatarMime,
        avatarUrl: avatarMeta.avatarUrl,
        roles: resolved.roles,
        permissions: resolved.permissions,
        hasWildcard: resolved.hasWildcard,
        isAdmin: resolved.roles.includes(USER_ROLE.ADMIN)
    };

    userAccessCache.set(numUid, {
        value,
        expiresAt: now + USER_ACCESS_CACHE_TTL_MS
    });

    return {
        ...value,
        roles: [...value.roles],
        permissions: [...value.permissions]
    };
}

/**
 * 清理进程内用户状态与权限缓存（角色/状态/资料调整或单元测试时调用）
 * @param {number} [uid] - 省略时清空全部缓存
 */
export function invalidateUserAccessCache(uid) {
    if (uid === undefined || uid === null) {
        userAccessCache.clear();
        return;
    }
    userAccessCache.delete(Number(uid));
}
