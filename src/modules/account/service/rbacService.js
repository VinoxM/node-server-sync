import userRoleRep from '../repository/userRoleRep.js';
import { USER_ROLE } from '../constants/roleConst.js';
import { resolvePermissionsFromRoles } from '../utils/rbacUtil.js';

/** 用户角色与权限短缓存 TTL (30s，角色变更时即时失效) */
const USER_ACCESS_CACHE_TTL_MS = 30 * 1000;

/** @type {Map<number, { value: { uid: number, roles: string[], permissions: string[], hasWildcard: boolean, isAdmin: boolean }, expiresAt: number }>} */
const userAccessCache = new Map();

/**
 * 解析指定用户当前实时的角色列表与展开后的有效权限集合（带 30s 短缓存）
 * 存量用户在 user_roles 中无记录时默认拥有 ['user'] 基准角色
 * @param {number} uid
 * @returns {Promise<{ uid: number, roles: string[], permissions: string[], hasWildcard: boolean, isAdmin: boolean }>}
 */
export async function resolveUserAccess(uid) {
    const numUid = Number(uid);
    if (!Number.isFinite(numUid) || numUid <= 0) {
        const fallback = resolvePermissionsFromRoles([]);
        return {
            uid: numUid || 0,
            roles: fallback.roles,
            permissions: fallback.permissions,
            hasWildcard: fallback.hasWildcard,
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

    const dbRoles = await userRoleRep.selectRolesByUid(numUid);
    const resolved = resolvePermissionsFromRoles(dbRoles);
    const value = {
        uid: numUid,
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
 * 清理进程内用户权限缓存（角色调整或单元测试时调用）
 * @param {number} [uid] - 省略时清空全部缓存
 */
export function invalidateUserAccessCache(uid) {
    if (uid === undefined || uid === null) {
        userAccessCache.clear();
        return;
    }
    userAccessCache.delete(Number(uid));
}
