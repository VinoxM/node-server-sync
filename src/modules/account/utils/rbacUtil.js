import { ALL_PERMISSION_CODES, PERMISSION, PERMISSION_MAP } from '../constants/permissionConst.js';
import { DEFAULT_USER_ROLES, USER_ROLE_MAP, normalizeUserRole } from '../constants/roleConst.js';

/**
 * 归一化角色列表（去重、过滤非法值、按注册表 order 排序；为空时回落为 ['user']）
 * @param {Array<string>|string|null|undefined} rawRoles
 * @param {{ fallbackToDefault?: boolean }} [options={}]
 * @returns {string[]}
 */
export function normalizeRoles(rawRoles, { fallbackToDefault = true } = {}) {
    const arr = Array.isArray(rawRoles)
        ? rawRoles
        : (typeof rawRoles === 'string' ? [rawRoles] : []);

    const unique = new Set();
    for (const item of arr) {
        const clean = normalizeUserRole(item);
        if (clean) {
            unique.add(clean);
        }
    }

    if (unique.size === 0) {
        return fallbackToDefault ? [...DEFAULT_USER_ROLES] : [];
    }

    return Array.from(unique).sort((a, b) => {
        const orderA = USER_ROLE_MAP[a]?.order ?? 999;
        const orderB = USER_ROLE_MAP[b]?.order ?? 999;
        return orderA - orderB;
    });
}

/**
 * 递归展开权限点的 implies 前置依赖链（防环、去重、保持先依赖后自身的稳定顺序）
 * @param {Iterable<string>} permissions
 * @returns {string[]}
 */
export function expandImpliedPermissions(permissions) {
    const resolved = [];
    const seen = new Set();

    const visit = (code, visiting = new Set()) => {
        if (!code || seen.has(code) || visiting.has(code)) {
            return;
        }
        if (code === PERMISSION.ALL) {
            seen.add(PERMISSION.ALL);
            resolved.push(PERMISSION.ALL);
            return;
        }
        visiting.add(code);
        const def = PERMISSION_MAP[code];
        if (def && Array.isArray(def.implies)) {
            for (const dep of def.implies) {
                visit(dep, visiting);
            }
        }
        visiting.delete(code);
        if (!seen.has(code)) {
            seen.add(code);
            resolved.push(code);
        }
    };

    for (const code of permissions || []) {
        visit(code);
    }
    return resolved;
}

/**
 * 根据角色集合计算用户的全部有效权限列表（含 implies 展开）
 * 注：若角色集合包含通配符 `*`，返回数组首位包含 `'*'` 并附带全部已定义权限，兼顾通配判定与前端展示。
 * @param {string[]} roles
 * @returns {{ roles: string[], permissions: string[], hasWildcard: boolean }}
 */
export function resolvePermissionsFromRoles(roles) {
    const normalizedRoles = normalizeRoles(roles);
    const rawPerms = new Set();
    let hasWildcard = false;

    for (const role of normalizedRoles) {
        const def = USER_ROLE_MAP[role];
        if (!def) continue;
        for (const perm of def.permissions || []) {
            if (perm === PERMISSION.ALL) {
                hasWildcard = true;
            } else {
                rawPerms.add(perm);
            }
        }
    }

    if (hasWildcard) {
        return {
            roles: normalizedRoles,
            permissions: [PERMISSION.ALL, ...ALL_PERMISSION_CODES],
            hasWildcard: true
        };
    }

    return {
        roles: normalizedRoles,
        permissions: expandImpliedPermissions(rawPerms),
        hasWildcard: false
    };
}

/**
 * 将单字符串或数组形式的权限要求归一化为数组
 * @param {string | string[] | null | undefined} required
 * @returns {string[]}
 */
export function normalizePermissionRequirement(required) {
    if (!required) return [];
    if (typeof required === 'string') {
        const clean = required.trim();
        return clean ? [clean] : [];
    }
    if (Array.isArray(required)) {
        return Array.from(new Set(required.map((p) => String(p || '').trim()).filter(Boolean)));
    }
    return [];
}

/**
 * 校验当前权限集是否满足全部所需权限（支持 `*` 通配符）
 * @param {Iterable<string>|null|undefined} userPermissions
 * @param {string | string[] | null | undefined} requiredPermissions
 * @returns {boolean}
 */
export function hasAllPermissions(userPermissions, requiredPermissions) {
    const required = normalizePermissionRequirement(requiredPermissions);
    if (required.length === 0) {
        return true;
    }
    const permSet = userPermissions instanceof Set ? userPermissions : new Set(userPermissions || []);
    if (permSet.has(PERMISSION.ALL)) {
        return true;
    }
    return required.every((perm) => permSet.has(perm));
}

/**
 * 校验用户角色集合是否命中允许的角色白名单（任一匹配即通过）
 * @param {Iterable<string>|null|undefined} userRoles
 * @param {string | string[] | null | undefined} allowedRoles
 * @returns {boolean}
 */
export function hasAnyRole(userRoles, allowedRoles) {
    const required = normalizePermissionRequirement(allowedRoles);
    if (required.length === 0) {
        return true;
    }
    const roleSet = userRoles instanceof Set ? userRoles : new Set(userRoles || []);
    return required.some((role) => roleSet.has(role));
}

/**
 * 计算 PAT / MCP 运行期实际生效权限：`token.scopes ∩ user.effectivePermissions`
 * 确保用户权限被回收后，存量 PAT 不会越权执行超出用户当前能力的工具
 * @param {string[]} tokenScopes
 * @param {Iterable<string>} userPermissions
 * @returns {string[]}
 */
export function intersectScopesWithPermissions(tokenScopes, userPermissions) {
    if (!Array.isArray(tokenScopes) || tokenScopes.length === 0) {
        return [];
    }
    const permSet = userPermissions instanceof Set ? userPermissions : new Set(userPermissions || []);
    if (permSet.has(PERMISSION.ALL)) {
        return Array.from(new Set(tokenScopes));
    }
    return Array.from(new Set(tokenScopes.filter((scope) => permSet.has(scope))));
}
