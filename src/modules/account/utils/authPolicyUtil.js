import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { ALL_PERMISSION_CODES, PERMISSION, PERMISSION_MAP } from '../constants/permissionConst.js';
import { normalizePermissionRequirement } from './rbacUtil.js';

const REGISTERED_PERMISSION_SET = new Set(ALL_PERMISSION_CODES);

/**
 * 校验并归一化一组必填细粒度权限点（加载期 fail-fast 防拼写错漏或误传通配符 `*`）
 * @param {string | ReadonlyArray<string>} permissions
 * @param {string} callerName
 * @returns {ReadonlyArray<string>}
 */
export function assertValidPermissions(permissions, callerName = 'authPolicy') {
    const normalized = normalizePermissionRequirement(permissions);
    if (normalized.length === 0) {
        throw new Error(`[${callerName}] permissions must be a non-empty permission code or array.`);
    }
    for (const code of normalized) {
        if (code === PERMISSION.ALL || !REGISTERED_PERMISSION_SET.has(code)) {
            throw new Error(`[${callerName}] invalid or unregistered permission code: "${code}".`);
        }
    }
    return Object.freeze(normalized);
}

/**
 * 校验并归一化允许通过 PAT 委派的细粒度权限点（强制要求 patIssuable === true，加载期 fail-fast）
 * @param {string | ReadonlyArray<string>} permissions
 * @param {string} [callerName='authPat']
 * @returns {ReadonlyArray<string>}
 */
export function assertValidPatPermissions(permissions, callerName = 'authPat') {
    const normalized = assertValidPermissions(permissions, callerName);
    for (const code of normalized) {
        if (PERMISSION_MAP[code]?.patIssuable !== true) {
            throw new Error(`[${callerName}] permission "${code}" is not patIssuable and cannot be delegated via PAT.`);
        }
    }
    return normalized;
}

/**
 * 递归判断路由鉴权配置是否显式包含 `mode: 'pat'` 分支（供 needSecretGuard 编译期预判）
 * @param {boolean | import('#types/routeTypes.d.ts').ApiNeedAuthConfig | null | undefined} rawPolicy
 * @returns {boolean}
 */
export function policyAllowsPat(rawPolicy) {
    if (!rawPolicy || typeof rawPolicy !== 'object') {
        return false;
    }
    if (Array.isArray(rawPolicy.anyOf)) {
        return rawPolicy.anyOf.some((branch) => policyAllowsPat(branch));
    }
    return rawPolicy.mode === 'pat';
}

/**
 * 归一化并校验 conditionalPermissions 列表
 * @param {ReadonlyArray<import('#types/routeTypes.d.ts').ApiConditionalPermission>} [conditionalPermissions]
 * @param {string} callerName
 * @returns {ReadonlyArray<import('#types/routeTypes.d.ts').ApiConditionalPermission> | undefined}
 */
function normalizeConditionalPermissions(conditionalPermissions, callerName) {
    if (!conditionalPermissions) return undefined;
    if (!Array.isArray(conditionalPermissions) || conditionalPermissions.length === 0) {
        throw new Error(`[${callerName}] conditionalPermissions must be a non-empty array when provided.`);
    }
    return Object.freeze(conditionalPermissions.map((rule, idx) => {
        if (!rule || typeof rule.when !== 'function') {
            throw new Error(`[${callerName}] conditionalPermissions[${idx}].when must be a function.`);
        }
        return Object.freeze({
            when: rule.when,
            permissions: assertValidPermissions(rule.permissions, `${callerName}.conditionalPermissions[${idx}]`)
        });
    }));
}

/**
 * 归一化客户端白名单
 * @param {string | ReadonlyArray<string> | null | undefined} clients
 * @returns {ReadonlyArray<string> | undefined}
 */
function normalizeClients(clients) {
    if (!clients) return undefined;
    const arr = Array.isArray(clients) ? clients : [clients];
    const clean = Array.from(new Set(arr.map((c) => String(c || '').trim()).filter(Boolean)));
    return clean.length > 0 ? Object.freeze(clean) : undefined;
}

const AUTH_PUBLIC_SINGLETON = Object.freeze({
    mode: 'public'
});

/**
 * 显式声明公开游客接口（不要求登录，注入 anonymous req.actor）
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authPublic() {
    return AUTH_PUBLIC_SINGLETON;
}

/**
 * 显式声明可选登录接口（有凭据则按 RBAC 解析并注入完整 req.actor，无凭据注入 anonymous 不拦截）
 * 适用于公开检索登录态增强、以及需要在业务层做对象级鉴权（BOLA）的接口
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authOptional(extra = undefined) {
    if (!extra || Object.keys(extra).length === 0) {
        return Object.freeze({ mode: 'optional' });
    }
    const config = {
        ...extra,
        mode: 'optional'
    };
    if (extra.clients) {
        config.clients = normalizeClients(extra.clients);
    }
    return Object.freeze(config);
}

/**
 * 显式声明内部服务 / 机器脚本 / Webhook 通道（须与 allowCIDR / needSecret / serviceCheck 配合使用）
 * @param {string} [serviceName='internal-service'] - 服务通道标识名（写入 req.actor.serviceName）
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authService(serviceName = 'internal-service', extra = undefined) {
    const cleanName = typeof serviceName === 'string' && serviceName.trim()
        ? serviceName.trim()
        : 'internal-service';
    return Object.freeze({
        ...(extra || {}),
        mode: 'service',
        serviceName: cleanName
    });
}

/**
 * 显式声明登录态接口（任意合法已登录用户或限定客户端白名单，通常按 uid 隔离本人数据）
 * @param {string | ReadonlyArray<string> | null} [clients] - 允许的客户端白名单，省略表示允许任意合法客户端
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authAuthenticated(clients = undefined, extra = undefined) {
    const config = {
        ...(extra || {}),
        mode: 'required'
    };
    const normalizedClients = normalizeClients(clients ?? extra?.clients);
    if (normalizedClients) {
        config.clients = normalizedClients;
    }
    if (extra?.conditionalPermissions) {
        config.conditionalPermissions = normalizeConditionalPermissions(extra.conditionalPermissions, 'authAuthenticated');
    }
    if (extra?.roles) {
        config.roles = Object.freeze([...extra.roles]);
    }
    return Object.freeze(config);
}

/**
 * 显式声明需要指定客户端 + 细粒度权限点的受控接口
 * @param {string | ReadonlyArray<string>} clients
 * @param {string | ReadonlyArray<string>} permissions
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authPermission(clients, permissions, extra = undefined) {
    const normalizedClients = normalizeClients(clients);
    const normalizedPerms = assertValidPermissions(permissions, 'authPermission');
    const config = {
        ...(extra || {}),
        mode: 'required',
        permissions: normalizedPerms
    };
    if (normalizedClients) {
        config.clients = normalizedClients;
    }
    if (extra?.conditionalPermissions) {
        config.conditionalPermissions = normalizeConditionalPermissions(extra.conditionalPermissions, 'authPermission');
    }
    if (extra?.roles) {
        config.roles = Object.freeze([...extra.roles]);
    }
    return Object.freeze(config);
}

/**
 * 显式声明 node-manage 后台专属受控接口（强制 client-manage + 指定细粒度权限点）
 * @param {string | ReadonlyArray<string>} permissions
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authManage(permissions, extra = undefined) {
    const normalizedPerms = assertValidPermissions(permissions, 'authManage');
    const config = {
        ...(extra || {}),
        mode: 'required',
        clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
        permissions: normalizedPerms
    };
    if (extra?.conditionalPermissions) {
        config.conditionalPermissions = normalizeConditionalPermissions(extra.conditionalPermissions, 'authManage');
    }
    if (extra?.roles) {
        config.roles = Object.freeze([...extra.roles]);
    }
    return Object.freeze(config);
}

/**
 * 显式声明允许个人访问令牌（PAT，Authorization: Bearer mbt_...）调用的受控策略
 * - 强制要求非空具体权限码，且全部权限码必须具备 `patIssuable: true`；
 * - 支持独立用于纯脚本/公网 API，也可与 `authManage` 通过 `authAnyOf` 组合为人机双通道。
 * @param {string | ReadonlyArray<string>} permissions
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authPat(permissions, extra = undefined) {
    const normalizedPerms = assertValidPatPermissions(permissions, 'authPat');
    if (Array.isArray(extra?.roles) && extra.roles.length > 0) {
        throw new Error('[authPat] roles constraint is not supported for PAT policies; declare patIssuable permissions instead.');
    }
    const config = {
        ...(extra || {}),
        mode: 'pat',
        permissions: normalizedPerms
    };
    if (extra?.conditionalPermissions) {
        if (!Array.isArray(extra.conditionalPermissions) || extra.conditionalPermissions.length === 0) {
            throw new Error('[authPat] conditionalPermissions must be a non-empty array when provided.');
        }
        config.conditionalPermissions = Object.freeze(extra.conditionalPermissions.map((rule, idx) => {
            if (!rule || typeof rule.when !== 'function') {
                throw new Error(`[authPat] conditionalPermissions[${idx}].when must be a function.`);
            }
            return Object.freeze({
                when: rule.when,
                permissions: assertValidPatPermissions(rule.permissions, `authPat.conditionalPermissions[${idx}]`)
            });
        }));
    }
    return Object.freeze(config);
}

/**
 * 声明正交 OR 组合策略（任一分支通过即放行，例如：后台管理员 OR PAT 自动化脚本）
 * @param {...import('#types/routeTypes.d.ts').ApiNeedAuthConfig} branches
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function authAnyOf(...branches) {
    const flat = branches.flat().filter(Boolean);
    if (flat.length < 2) {
        throw new Error('[authAnyOf] requires at least 2 policy branches.');
    }
    return Object.freeze({
        anyOf: Object.freeze(flat.map((b) => Object.freeze({ ...b })))
    });
}
