import apiHeaderConst from '#constants/apiHeaderConst.js';
import { getRequestHost, getRequestRealIp } from '#utils/requestUtil.js';
import { matchesAllowCIDR, matchesAllowHosts } from '#utils/hostMatchUtil.js';
import { ipBlocker } from '#core/instance/ipBlocker.js';
import { totpCrypto } from '#core/instance/totpCrypto.js';
import { defaultAuthEngine, createActor } from '#api/core/authEngine.js';

/**
 * 构造标准实时通道准入异常对象
 * @param {string} msg
 * @param {number} status
 * @param {number} [code]
 */
export function createChannelError(msg, status = 403, code = -status) {
    const err = new Error(msg);
    err.msg = msg;
    err.status = status;
    err.code = code;
    return err;
}

/**
 * 安全解析原始请求 URL（固定使用 http://localhost 作为 base，绝不拼接不可信的 req.headers.host）
 * @param {{ url?: string }} req
 * @returns {{ pathname: string, searchParams: URLSearchParams, query: Record<string, string> }}
 */
export function parseRequestUrlSafe(req) {
    const rawUrl = typeof req?.url === 'string' && req.url.length > 0 ? req.url : '/';
    let parsed;
    try {
        parsed = new URL(rawUrl, 'http://localhost');
    } catch {
        return {
            pathname: '/',
            searchParams: new URLSearchParams(),
            query: {}
        };
    }
    const query = {};
    for (const [key, value] of parsed.searchParams.entries()) {
        if (!(key in query)) {
            query[key] = value;
        }
    }
    return {
        pathname: parsed.pathname,
        searchParams: parsed.searchParams,
        query
    };
}

/**
 * 为配置了 totpSecret 的频道补充标准 serviceCheck 包装，
 * 既保持 AuthEngine 零 TOTP 耦合，又使 mode='service' 完整满足 strict 启动审计
 * @param {Record<string, any>} channelConf
 * @returns {Record<string, any>}
 */
function buildCompilableChannelConfig(channelConf) {
    const hasTotp = Boolean(channelConf?.totpSecret || channelConf?.secret);
    if (!hasTotp) {
        return channelConf;
    }
    const totpCheck = ({ requestQuery }) => Boolean(totpCrypto.verify(requestQuery?.secret ?? ''));
    const rawNeedAuth = channelConf.needAuth;
    if (!rawNeedAuth || typeof rawNeedAuth !== 'object') {
        return channelConf;
    }
    if (Array.isArray(rawNeedAuth.anyOf)) {
        return {
            ...channelConf,
            needAuth: {
                ...rawNeedAuth,
                anyOf: rawNeedAuth.anyOf.map((branch) => (
                    branch?.mode === 'service' && typeof branch.serviceCheck !== 'function'
                        ? { ...branch, serviceCheck: totpCheck }
                        : branch
                ))
            }
        };
    }
    if (rawNeedAuth.mode === 'service' && typeof rawNeedAuth.serviceCheck !== 'function') {
        return {
            ...channelConf,
            needAuth: {
                ...rawNeedAuth,
                serviceCheck: totpCheck
            }
        };
    }
    return channelConf;
}

/**
 * 启动/注册期预编译实时通道安全策略（复用 AuthEngine.compileRouteAuth，Fail-Fast 校验 Default Deny、权限码与防护不变量）
 * @param {'sse' | 'ws'} protocol
 * @param {import('#types/socketTypes.d.ts').SSEChannelConfig | import('#types/socketTypes.d.ts').SocketChannelConfig} channelConf
 * @param {{
 *   authEngine?: import('#api/core/authEngine.js').AuthEngine,
 *   auditMode?: 'off' | 'warn' | 'strict'
 * }} [options={}]
 * @returns {Readonly<Record<string, any>>}
 */
export function compileChannelPolicy(protocol, channelConf, options = {}) {
    const authEngine = options.authEngine || defaultAuthEngine;
    const channelName = String(channelConf?.channel || 'unknown').trim() || 'unknown';
    const routeKey = `${protocol}:${channelName}`;
    const compilableConf = buildCompilableChannelConfig(channelConf || {});
    return authEngine.compileRouteAuth(routeKey, compilableConf, {
        auditMode: options.auditMode
    });
}

/**
 * 校验实时通道通信密钥（优先校验 Header `secret` 的 Base64 值；allowQuerySecret=true 时允许回落比对 Query 明文 `?secret=`）
 * @param {any} req
 * @param {any} channelConf
 */
function verifyChannelSecret(req, channelConf) {
    const secretSource = channelConf?.needSecret;
    if (!secretSource) return;
    const expectedSecret = typeof secretSource === 'function' ? secretSource() : secretSource;
    if (!expectedSecret) return;

    const headerKey = apiHeaderConst.SECRET;
    const headerVal = req?.headers?.[headerKey];
    if (typeof headerVal === 'string' && headerVal === btoa(expectedSecret)) {
        return;
    }
    if (channelConf.allowQuerySecret === true) {
        const queryVal = req?.query?.secret;
        if (typeof queryVal === 'string' && queryVal === expectedSecret) {
            return;
        }
    }
    throw createChannelError('Permission denied.', 401, -401);
}

/**
 * 实时通道统一连接准入管线（SSEStore 与 WSStore 共用）：
 * 1. 安全补齐 req.query / searchParams；
 * 2. 专属路由防重复鉴权：当 skipPreAuthenticated=true 且上游路由已完成认证（req.actor.isAuthenticated 或 req.userInfo 就绪），
 *    跳过重复的 ipBlocker / needSecret / AuthEngine 认证；
 * 3. 完整管线：ipBlocker (403) -> allowHosts/allowCIDR (403) -> TOTP (401) -> needSecret (401)
 *    -> AuthEngine.authenticateAndAuthorize (401/403, 注入 req.actor & req.userInfo) -> 业务 validator (400/403)。
 * @param {any} req
 * @param {any} channelConf
 * @param {Readonly<Record<string, any>>} compiledPolicy
 * @param {{
 *   protocol: 'sse' | 'ws',
 *   clients?: any,
 *   authEngine?: import('#api/core/authEngine.js').AuthEngine,
 *   checkIpBlocker?: boolean,
 *   skipPreAuthenticated?: boolean
 * }} options
 * @returns {Promise<{ realIp: string, searchParams: URLSearchParams, actor: import('#types/routeTypes.d.ts').ApiActor }>}
 */
export async function admitChannelRequest(req, channelConf, compiledPolicy, options) {
    const {
        protocol,
        clients = null,
        authEngine = defaultAuthEngine,
        checkIpBlocker = true,
        skipPreAuthenticated = false
    } = options || {};

    const parsed = parseRequestUrlSafe(req);
    if (!req.query || typeof req.query !== 'object') {
        req.query = parsed.query;
    }
    const realIp = getRequestRealIp(req);

    const hasPreAuthActor = Boolean(req?.actor?.isAuthenticated);
    const hasPreAuthUserInfo = Boolean(req?.userInfo && Number(req.userInfo.id) > 0);
    const isPreAuthenticated = skipPreAuthenticated && (hasPreAuthActor || hasPreAuthUserInfo);

    if (isPreAuthenticated) {
        if (!req.actor && hasPreAuthUserInfo) {
            req.actor = createActor({ type: 'user', userInfo: req.userInfo });
        }
    } else {
        // 1. IP 封禁校验
        if (checkIpBlocker && !ipBlocker.check(realIp, protocol === 'ws' ? 'socket' : protocol)) {
            throw createChannelError('Forbidden.', 403, -403);
        }

        // 2. Host / CIDR 白名单校验
        const allowHosts = Array.isArray(channelConf?.allowHosts) ? channelConf.allowHosts : [];
        if (allowHosts.length > 0 && !matchesAllowHosts(getRequestHost(req), allowHosts)) {
            throw createChannelError('Host Not Allowed.', 403, -403);
        }
        const allowCIDR = Array.isArray(channelConf?.allowCIDR) ? channelConf.allowCIDR : [];
        if (allowCIDR.length > 0 && !matchesAllowCIDR(realIp, allowCIDR)) {
            throw createChannelError('Forbidden.', 403, -403);
        }

        // 3. TOTP 动态口令校验（兼容旧 WS 能力）
        if (channelConf?.totpSecret || channelConf?.secret) {
            const urlSecret = req.query?.secret ?? parsed.searchParams.get('secret') ?? '';
            if (!totpCrypto.verify(String(urlSecret))) {
                throw createChannelError('Permission denied.', 401, -401);
            }
        }

        // 4. 通信密钥校验
        verifyChannelSecret(req, channelConf);

        // 5. AuthEngine 统一 RBAC 鉴权与 req.actor / req.userInfo 注入（支持一次性短效 Ticket）
        await authEngine.authenticateAndAuthorize(req, compiledPolicy, channelConf, {
            protocol,
            target: channelConf?.channel,
            allowTicket: Boolean(channelConf?.allowTicket || channelConf?.allowStreamTicket)
        });
    }

    // 6. 频道业务 validator 校验
    if (typeof channelConf?.validator === 'function') {
        const valid = await Promise.resolve(channelConf.validator(req, clients));
        if (!valid) {
            throw createChannelError('Channel validation failed.', 400, -400);
        }
    } else if (typeof channelConf?.validation === 'function') {
        const valid = await Promise.resolve(channelConf.validation(realIp, parsed.searchParams));
        if (!valid) {
            throw createChannelError('Channel validation failed.', 400, -400);
        }
    }

    return {
        realIp,
        searchParams: parsed.searchParams,
        actor: req.actor
    };
}
