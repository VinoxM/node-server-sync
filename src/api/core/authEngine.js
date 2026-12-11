import { ALL_PERMISSION_CODES, CLIENT_REQUIRED_PERMISSIONS, PERMISSION } from '#modules/account/constants/permissionConst.js';
import { hasAllPermissions, hasAnyRole, normalizePermissionRequirement } from '#modules/account/utils/rbacUtil.js';
import { resolveUserAccess } from '#modules/account/service/rbacService.js';
import { touchDeviceActiveTime } from '#modules/account/service/userDeviceService.js';
import { decodeAuthorization } from '#modules/authorization/authorizationService.js';
import { getRequestHost, getRequestRealIp } from '#utils/requestUtil.js';

const REGISTERED_PERMISSION_SET = new Set(ALL_PERMISSION_CODES);

/**
 * 抛出标准业务鉴权错误（兼容未注入 globalThis.__throwMessage 的纯单测环境）
 * @param {string} msg
 * @param {number} code
 * @param {number} status
 */
function throwAuthError(msg, code, status) {
    if (typeof globalThis.__throwMessage === 'function') {
        globalThis.__throwMessage(msg, code, status);
    }
    const err = new Error(msg);
    err.msg = msg;
    err.code = code;
    err.status = status;
    throw err;
}

/**
 * 构造不可变请求主体 ApiActor
 * @param {{
 *   type: 'anonymous' | 'user' | 'service',
 *   userInfo?: any,
 *   serviceName?: string | null
 * }} options
 * @returns {import('#types/routeTypes.d.ts').ApiActor}
 */
export function createActor({ type, userInfo = null, serviceName = null }) {
    const isUser = type === 'user' && !!userInfo;
    const isService = type === 'service';
    const isAuthenticated = isUser || isService;
    const roles = isUser && Array.isArray(userInfo.roles) ? Object.freeze([...userInfo.roles]) : Object.freeze([]);
    const permissions = isUser && Array.isArray(userInfo.permissions) ? Object.freeze([...userInfo.permissions]) : Object.freeze([]);
    const frozenUserInfo = isUser
        ? Object.freeze({
            ...userInfo,
            roles,
            permissions
        })
        : null;

    const actor = {
        type: isUser ? 'user' : (isService ? 'service' : 'anonymous'),
        isAuthenticated,
        isUser,
        isService,
        uid: isUser ? (userInfo.id ?? null) : null,
        uname: isUser ? (userInfo.uname ?? null) : null,
        clientId: isUser ? (userInfo.clientId ?? null) : null,
        deviceId: isUser ? (userInfo.deviceId ?? null) : null,
        serviceName: isService ? (serviceName || 'internal-service') : null,
        roles,
        permissions,
        userInfo: frozenUserInfo,

        can(requiredPermissions) {
            if (!isUser) return false;
            return hasAllPermissions(permissions, requiredPermissions);
        },

        hasRole(allowedRoles) {
            if (!isUser) return false;
            return hasAnyRole(roles, allowedRoles);
        },

        assertAuthenticated(msg = 'Permission denied.') {
            if (!isUser) {
                throwAuthError(msg, -401, 401);
            }
        },

        assertClient(clients, msg = 'Permission denied.') {
            if (!isUser) {
                throwAuthError(msg, -401, 401);
            }
            if (Array.isArray(clients) && clients.length > 0 && !clients.includes(userInfo.clientId)) {
                throwAuthError(msg, -401, 401);
            }
        },

        assertCan(requiredPermissions, msg = 'Forbidden: insufficient permissions.') {
            if (!isUser) {
                throwAuthError('Permission denied.', -401, 401);
            }
            if (!hasAllPermissions(permissions, requiredPermissions)) {
                throwAuthError(msg, -403, 403);
            }
        }
    };

    return Object.freeze(actor);
}

/** 单例匿名主体 */
export const ANONYMOUS_ACTOR = createActor({ type: 'anonymous' });

/**
 * 构造供 when / conditionalPermissions / verify / serviceCheck 使用的不可变请求上下文
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req
 * @returns {import('#types/routeTypes.d.ts').ApiAuthRequestContext}
 */
export function createAuthRequestContext(req) {
    return Object.freeze({
        requestHeaders: Object.freeze({ ...(req?.headers ?? {}) }),
        requestQuery: Object.freeze({ ...(req?.query ?? {}) }),
        requestParams: Object.freeze({ ...(req?.params ?? {}) }),
        realIp: req ? getRequestRealIp(req) : undefined,
        host: req ? getRequestHost(req) : undefined
    });
}

/**
 * 校验并归一化路由策略中引用的权限码列表（启动/编译期 fail-fast）
 * @param {string | ReadonlyArray<string> | undefined} rawPermissions
 * @param {string} contextLabel
 * @returns {ReadonlyArray<string>}
 */
function validateCompiledPermissions(rawPermissions, contextLabel) {
    const normalized = normalizePermissionRequirement(rawPermissions);
    for (const code of normalized) {
        if (code === PERMISSION.ALL || !REGISTERED_PERMISSION_SET.has(code)) {
            throw new Error(`[AuthEngine] Invalid or unregistered permission "${code}" in ${contextLabel}.`);
        }
    }
    return Object.freeze(normalized);
}

/**
 * 协议无关的实时用户主体解析器（HTTP / SSE / WebSocket / 业务层共享）
 * - 解析 JWT/Session 并通过 resolveUserAccess() 实时加载存在性、启用态、角色与展开权限；
 * - optional=true 时，无有效认证凭据回落为 ANONYMOUS_ACTOR；但若持有效凭据且账号已禁用，仍拒绝 403。
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req
 * @param {{ optional?: boolean, touchDevice?: boolean }} [options={}]
 * @returns {Promise<import('#types/routeTypes.d.ts').ApiActor>}
 */
export async function resolveRequestActor(req, { optional = false, touchDevice = false } = {}) {
    let rawUserInfo = null;
    try {
        rawUserInfo = await decodeAuthorization(req);
    } catch (err) {
        if (optional) {
            return ANONYMOUS_ACTOR;
        }
        throw err;
    }

    if (!rawUserInfo) {
        if (optional) {
            return ANONYMOUS_ACTOR;
        }
        throwAuthError('Permission denied.', -401, 401);
    }

    const access = await resolveUserAccess(rawUserInfo.id);
    if (!access.exists) {
        if (optional) {
            return ANONYMOUS_ACTOR;
        }
        throwAuthError('Permission denied.', -401, 401);
    }
    if (!access.isActive) {
        throwAuthError('Account is disabled.', -403, 403);
    }

    const enrichedUserInfo = {
        ...rawUserInfo,
        uname: access.uname || rawUserInfo.uname,
        nickname: access.nickname,
        displayName: access.displayName,
        avatarVersion: access.avatarVersion,
        avatarUrl: access.avatarUrl,
        status: access.status,
        roles: access.roles,
        permissions: access.permissions
    };

    if (touchDevice && enrichedUserInfo.deviceId) {
        touchDeviceActiveTime(enrichedUserInfo.id, enrichedUserInfo.deviceId, {
            clientId: enrichedUserInfo.clientId,
            loginIp: getRequestRealIp(req)
        });
    }

    return createActor({ type: 'user', userInfo: enrichedUserInfo });
}

/**
 * 递归编译单个 ApiNeedAuthConfig 节点
 * @param {boolean | import('#types/routeTypes.d.ts').ApiNeedAuthConfig} rawPolicy
 * @param {string} routeLabel
 * @returns {Readonly<Record<string, any>>}
 */
function compileSinglePolicy(rawPolicy, routeLabel) {
    if (typeof rawPolicy === 'boolean') {
        return Object.freeze({
            kind: 'single',
            mode: rawPolicy ? 'required' : 'public',
            explicit: true,
            clients: Object.freeze([]),
            permissions: Object.freeze([]),
            roles: Object.freeze([]),
            conditionalPermissions: Object.freeze([]),
            when: null,
            optionalWhenSkipped: true,
            verify: null,
            serviceName: null,
            serviceCheck: null
        });
    }

    if (!rawPolicy || typeof rawPolicy !== 'object') {
        throw new Error(`[AuthEngine] Invalid needAuth configuration on ${routeLabel}.`);
    }

    if (Array.isArray(rawPolicy.anyOf)) {
        if (rawPolicy.anyOf.length === 0) {
            throw new Error(`[AuthEngine] needAuth.anyOf must not be empty on ${routeLabel}.`);
        }
        const branches = rawPolicy.anyOf.map((branch, idx) =>
            compileSinglePolicy(branch, `${routeLabel}.anyOf[${idx}]`)
        );
        return Object.freeze({
            kind: 'anyOf',
            explicit: true,
            branches: Object.freeze(branches)
        });
    }

    const clients = Array.isArray(rawPolicy.clients)
        ? Object.freeze(Array.from(new Set(rawPolicy.clients.filter(Boolean))))
        : Object.freeze([]);
    const permissions = validateCompiledPermissions(rawPolicy.permissions, `${routeLabel}.permissions`);
    const roles = Array.isArray(rawPolicy.roles)
        ? Object.freeze(Array.from(new Set(rawPolicy.roles.filter(Boolean))))
        : Object.freeze([]);
    const conditionalPermissions = Array.isArray(rawPolicy.conditionalPermissions)
        ? Object.freeze(rawPolicy.conditionalPermissions.map((rule, idx) => {
            if (!rule || typeof rule.when !== 'function') {
                throw new Error(`[AuthEngine] conditionalPermissions[${idx}].when must be a function on ${routeLabel}.`);
            }
            const perms = validateCompiledPermissions(rule.permissions, `${routeLabel}.conditionalPermissions[${idx}]`);
            if (perms.length === 0) {
                throw new Error(`[AuthEngine] conditionalPermissions[${idx}].permissions must not be empty on ${routeLabel}.`);
            }
            return Object.freeze({ when: rule.when, permissions: perms });
        }))
        : Object.freeze([]);
    const when = typeof rawPolicy.when === 'function' ? rawPolicy.when : null;
    const verify = typeof rawPolicy.verify === 'function' ? rawPolicy.verify : null;
    const serviceCheck = typeof rawPolicy.serviceCheck === 'function' ? rawPolicy.serviceCheck : null;
    const optionalWhenSkipped = rawPolicy.optionalWhenSkipped !== false;

    const hasLegacyRequiredSignal = clients.length > 0
        || permissions.length > 0
        || roles.length > 0
        || conditionalPermissions.length > 0
        || !!when
        || !!verify;

    let mode = rawPolicy.mode;
    if (!mode) {
        mode = hasLegacyRequiredSignal ? 'required' : 'public';
    }
    if (!['public', 'optional', 'service', 'required'].includes(mode)) {
        throw new Error(`[AuthEngine] Unsupported needAuth.mode "${mode}" on ${routeLabel}.`);
    }

    return Object.freeze({
        kind: 'single',
        mode,
        explicit: true,
        clients,
        permissions,
        roles,
        conditionalPermissions,
        when,
        optionalWhenSkipped,
        verify,
        serviceName: mode === 'service' ? (rawPolicy.serviceName || 'internal-service') : null,
        serviceCheck
    });
}

/**
 * 扁平收集编译后策略的所有叶子分支（兼容 single 与 anyOf）
 * @param {Readonly<Record<string, any>>} compiled
 * @returns {Array<Readonly<Record<string, any>>>}
 */
function collectCompiledBranches(compiled) {
    if (!compiled) return [];
    if (compiled.kind === 'anyOf') {
        return compiled.branches.flatMap(collectCompiledBranches);
    }
    return [compiled];
}

/**
 * 按审计模式处理启动期策略违规（strict 阻断启动，warn 打日志，off 忽略）
 * @param {'off' | 'warn' | 'strict'} auditMode
 * @param {string} message
 */
function handleAuditViolation(auditMode, message) {
    if (auditMode === 'strict') {
        throw new Error(message);
    }
    if (auditMode === 'warn') {
        globalThis.__log?.warn?.(message);
    }
}

/**
 * 启动期安全不变量审计：
 * 1. 凡 mode='required' 且包含特权客户端（默认自动派生自 CLIENT_REQUIRED_PERMISSIONS）的分支，
 *    必须显式声明细粒度 permissions 或 conditionalPermissions；
 * 2. 凡 mode='service' 分支，必须至少具备 allowCIDR / needSecret(非 ignoreSecret) / serviceCheck / preCheck 之一。
 * @param {string} routeKey
 * @param {Readonly<Record<string, any>>} compiledPolicy
 * @param {import('#types/routeTypes.d.ts').ApiRouteConfig} routeConfig
 * @param {'off' | 'warn' | 'strict'} auditMode
 * @param {ReadonlySet<string>} privilegedClientSet
 */
function auditCompiledRoutePolicy(routeKey, compiledPolicy, routeConfig, auditMode, privilegedClientSet) {
    if (auditMode === 'off') return;
    const branches = collectCompiledBranches(compiledPolicy);
    for (const branch of branches) {
        if (branch.mode === 'required' && privilegedClientSet.size > 0) {
            const privilegedClients = branch.clients.filter((c) => privilegedClientSet.has(c));
            if (privilegedClients.length > 0) {
                const hasFineGrainedPerm = branch.permissions.length > 0 || branch.conditionalPermissions.length > 0;
                if (!hasFineGrainedPerm) {
                    handleAuditViolation(
                        auditMode,
                        `[AuthEngine] Route "${routeKey}" allows privileged client(s) [${privilegedClients.join(', ')}] without explicit fine-grained permissions.`
                    );
                }
            }
        }
        if (branch.mode === 'service') {
            const hasAllowCIDR = Array.isArray(routeConfig?.allowCIDR) && routeConfig.allowCIDR.length > 0;
            const hasSecret = routeConfig?.ignoreSecret !== true && Boolean(routeConfig?.needSecret);
            const hasServiceCheck = typeof branch.serviceCheck === 'function';
            const hasPreCheck = typeof routeConfig?.preCheck === 'function';
            if (!hasAllowCIDR && !hasSecret && !hasServiceCheck && !hasPreCheck) {
                handleAuditViolation(
                    auditMode,
                    `[AuthEngine] Route "${routeKey}" uses service mode without allowCIDR, needSecret, serviceCheck or preCheck.`
                );
            }
        }
    }
}

/**
 * 统一鉴权与授权核心引擎（ApiServer 必装核心组件）
 */
export class AuthEngine {
    /** @type {ReadonlySet<string>} */
    #requireFineGrainedClients;

    /**
     * @param {{ requireFineGrainedClients?: Iterable<string> }} [options={}]
     */
    constructor(options = {}) {
        const clients = options.requireFineGrainedClients ?? Object.keys(CLIENT_REQUIRED_PERMISSIONS);
        this.#requireFineGrainedClients = new Set(clients);
    }

    /**
     * 启动/注册期编译路由的 needAuth 配置，提前做权限码校验与 Default Deny 审计
     * @param {string} routeKey - 唯一路由键（如 `post:/media/manage/videos/delete`）
     * @param {import('#types/routeTypes.d.ts').ApiRouteConfig} routeConfig
     * @param {{ auditMode?: 'off' | 'warn' | 'strict', requireFineGrainedClients?: Iterable<string> }} [options={}]
     * @returns {Readonly<Record<string, any>>}
     */
    compileRouteAuth(routeKey, routeConfig, options = {}) {
        const rawPolicy = routeConfig?.needAuth;
        const auditMode = options.auditMode
            ?? (typeof globalThis.__env?.get === 'function' ? globalThis.__env.get('api.authAuditMode', 'strict') : 'strict');
        const privilegedClientSet = options.requireFineGrainedClients
            ? new Set(options.requireFineGrainedClients)
            : this.#requireFineGrainedClients;

        if (rawPolicy === undefined || rawPolicy === null) {
            if (auditMode === 'strict') {
                throw new Error(`[AuthEngine] Route "${routeKey}" is missing explicit needAuth declaration (Default Deny).`);
            }
            if (auditMode === 'warn') {
                globalThis.__log?.warn?.(`[AuthEngine] Route "${routeKey}" has no explicit needAuth declaration; falling back to public mode.`);
            }
            return Object.freeze({
                kind: 'single',
                mode: 'public',
                explicit: false,
                clients: Object.freeze([]),
                permissions: Object.freeze([]),
                roles: Object.freeze([]),
                conditionalPermissions: Object.freeze([]),
                when: null,
                optionalWhenSkipped: true,
                verify: null,
                serviceName: null,
                serviceCheck: null
            });
        }

        const compiled = compileSinglePolicy(rawPolicy, routeKey);
        auditCompiledRoutePolicy(routeKey, compiled, routeConfig, auditMode, privilegedClientSet);
        return compiled;
    }

    /**
     * 评估单个编译后的策略节点并返回最终 ApiActor
     * @param {import('#types/routeTypes.d.ts').ApiRequest} req
     * @param {Readonly<Record<string, any>>} compiled
     * @param {import('#types/routeTypes.d.ts').ApiAuthRequestContext} authReqCtx
     * @param {import('#types/routeTypes.d.ts').ApiRouteConfig} routeConfig
     * @param {{ touchDevice?: boolean }} [options={}]
     * @param {{ userIdentified?: boolean } | null} [evalState=null]
     * @returns {Promise<import('#types/routeTypes.d.ts').ApiActor>}
     */
    async #evaluateSingle(req, compiled, authReqCtx, routeConfig, options = {}, evalState = null) {
        const { mode } = compiled;

        if (mode === 'public') {
            return ANONYMOUS_ACTOR;
        }

        if (mode === 'optional') {
            const actor = await resolveRequestActor(req, { optional: true, touchDevice: options.touchDevice });
            if (actor.isUser && compiled.clients.length > 0 && !compiled.clients.includes(actor.clientId)) {
                return ANONYMOUS_ACTOR;
            }
            return actor;
        }

        if (mode === 'service') {
            if (compiled.serviceCheck) {
                const passed = await compiled.serviceCheck(authReqCtx);
                if (!passed) {
                    throwAuthError('Permission denied.', -401, 401);
                }
            }
            return createActor({
                type: 'service',
                serviceName: compiled.serviceName || 'internal-service'
            });
        }

        // mode === 'required'
        if (compiled.when && !compiled.when(authReqCtx)) {
            if (compiled.optionalWhenSkipped) {
                return resolveRequestActor(req, { optional: true, touchDevice: false });
            }
            return ANONYMOUS_ACTOR;
        }

        const actor = await resolveRequestActor(req, { optional: false, touchDevice: false });
        if (evalState) {
            evalState.userIdentified = true;
        }

        if (compiled.clients.length > 0 && !compiled.clients.includes(actor.clientId)) {
            throwAuthError('Permission denied.', -401, 401);
        }

        // 1. 特权客户端基线权限校验（自动保护全部 MANAGE 后台路由）
        const clientBaselinePerms = CLIENT_REQUIRED_PERMISSIONS[actor.clientId];
        if (clientBaselinePerms && !hasAllPermissions(actor.permissions, clientBaselinePerms)) {
            throwAuthError('Forbidden: insufficient permissions.', -403, 403);
        }

        // 2. 路由显式声明的细粒度权限点校验
        if (compiled.permissions.length > 0 && !hasAllPermissions(actor.permissions, compiled.permissions)) {
            throwAuthError('Forbidden: insufficient permissions.', -403, 403);
        }

        // 3. 路由可选角色白名单语法糖校验
        if (compiled.roles.length > 0 && !hasAnyRole(actor.roles, compiled.roles)) {
            throwAuthError('Forbidden: insufficient role.', -403, 403);
        }

        const verifyCtx = (compiled.conditionalPermissions.length > 0 || compiled.verify)
            ? Object.freeze({
                ...authReqCtx,
                userInfo: actor.userInfo,
                actor
            })
            : null;

        // 4. 条件追加细粒度权限点校验（如 MEDIA 登录 + inside=1 时追加校验 MEDIA_INSIDE）
        if (compiled.conditionalPermissions.length > 0) {
            for (const rule of compiled.conditionalPermissions) {
                if (rule.when(verifyCtx) && !hasAllPermissions(actor.permissions, rule.permissions)) {
                    throwAuthError('Forbidden: insufficient permissions.', -403, 403);
                }
            }
        }

        // 5. 自定义后置校验钩子
        if (compiled.verify) {
            const passed = await compiled.verify(verifyCtx);
            if (!passed) {
                throwAuthError('Permission denied.', -401, 401);
            }
        }

        if (options.touchDevice !== false && actor.deviceId) {
            touchDeviceActiveTime(actor.uid, actor.deviceId, {
                clientId: actor.clientId,
                loginIp: authReqCtx.realIp
            });
        }

        return actor;
    }

    /**
     * 评估任意编译后的策略（支持 single 与 anyOf OR 组合）并挂载 req.actor / req.userInfo
     * @param {import('#types/routeTypes.d.ts').ApiRequest} req
     * @param {Readonly<Record<string, any>>} compiledPolicy
     * @param {import('#types/routeTypes.d.ts').ApiRouteConfig} [routeConfig={}]
     * @returns {Promise<import('#types/routeTypes.d.ts').ApiActor>}
     */
    async authenticateAndAuthorize(req, compiledPolicy, routeConfig = {}) {
        const policy = compiledPolicy || this.compileRouteAuth(routeConfig?.routePath || 'ad-hoc', routeConfig, { auditMode: 'off' });
        if (policy.kind === 'single' && policy.mode === 'public') {
            req.actor = ANONYMOUS_ACTOR;
            return ANONYMOUS_ACTOR;
        }
        const authReqCtx = createAuthRequestContext(req);

        let actor = ANONYMOUS_ACTOR;
        if (policy.kind === 'anyOf') {
            let bestError = null;
            let matched = false;
            let hadUserRejection = false;
            for (const branch of policy.branches) {
                // 前置非 service 分支一旦识别出有效登录用户（或因账号禁用/权限不足抛 403）并拒绝，
                // 严禁继续回落至后续 service 分支，防止无权用户借双通道接口绕过 RBAC（不影响多用户分支 OR 策略）
                if (branch.mode === 'service' && hadUserRejection) {
                    continue;
                }
                const evalState = { userIdentified: false };
                try {
                    actor = await this.#evaluateSingle(req, branch, authReqCtx, routeConfig, { touchDevice: true }, evalState);
                    matched = true;
                    break;
                } catch (err) {
                    if (branch.mode !== 'service' && (err?.status === 403 || evalState.userIdentified)) {
                        hadUserRejection = true;
                    }
                    // 优先保留 403（已识别身份但无权限）优于 401（未认证）
                    if (!bestError || (err?.status === 403 && bestError?.status !== 403)) {
                        bestError = err;
                    }
                }
            }
            if (!matched) {
                throw bestError || new Error('Permission denied.');
            }
        } else {
            actor = await this.#evaluateSingle(req, policy, authReqCtx, routeConfig, { touchDevice: true });
        }

        req.actor = actor;
        if (actor.isUser) {
            req.userInfo = { ...actor.userInfo };
        }
        return actor;
    }
}

/** 全局默认鉴权引擎单例 */
export const defaultAuthEngine = new AuthEngine();
