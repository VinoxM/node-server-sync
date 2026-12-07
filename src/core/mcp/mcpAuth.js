import { getRequestRealIp } from '#utils/requestUtil.js';
import { API_TOKEN_PREFIX } from '#modules/account/constants/apiTokenConst.js';
import { hasAllPermissions } from '#modules/account/utils/rbacUtil.js';
import apiTokenService from '#modules/account/service/apiTokenService.js';

/**
 * @typedef {import('#types/routeTypes.d.ts').ApiRequest} ApiRequest
 * @typedef {import('#types/mcpTypes.d.ts').McpAuthConfig} McpAuthConfig
 * @typedef {import('#types/mcpTypes.d.ts').McpAuthContext} McpAuthContext
 */

/**
 * 从标准 Authorization 请求头提取 Bearer 令牌
 * @param {ApiRequest} req
 * @returns {string}
 */
export function extractBearerToken(req) {
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization || '';
    if (typeof authHeader !== 'string') return '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

/**
 * 归一化任意鉴权策略返回的上下文为标准 McpAuthContext
 * @param {Partial<McpAuthContext>} rawCtx
 * @param {string} defaultStrategy
 * @param {string} clientIp
 * @returns {McpAuthContext}
 */
function normalizeAuthContext(rawCtx, defaultStrategy, clientIp) {
    const tokenPrefix = rawCtx.tokenPrefix ? String(rawCtx.tokenPrefix) : '';
    return {
        strategy: rawCtx.strategy || defaultStrategy,
        tokenId: rawCtx.tokenId ? String(rawCtx.tokenId) : '',
        uid: rawCtx.uid !== undefined ? rawCtx.uid : null,
        name: rawCtx.name ? String(rawCtx.name) : '',
        tokenPrefix,
        deviceId: rawCtx.deviceId || `mcp:${tokenPrefix || 'agent'}`,
        scopes: Array.isArray(rawCtx.scopes) ? [...rawCtx.scopes] : [],
        roles: Array.isArray(rawCtx.roles) ? [...rawCtx.roles] : [],
        clientIp: rawCtx.clientIp || clientIp,
        ...(rawCtx.extra ? { extra: rawCtx.extra } : {})
    };
}

/** 内置鉴权策略表（支持运行期按需扩展） */
const authStrategies = new Map([
    ['pat', async (req, rawToken, clientIp) => {
        if (!rawToken || !rawToken.startsWith(API_TOKEN_PREFIX)) {
            return null;
        }
        const verified = await apiTokenService.verifyApiToken(rawToken, clientIp);
        if (!verified) {
            return null;
        }
        return normalizeAuthContext({
            strategy: 'pat',
            tokenId: verified.id,
            uid: verified.uid,
            name: verified.name,
            tokenPrefix: verified.tokenPrefix,
            roles: verified.roles,
            scopes: verified.scopes
        }, 'pat', clientIp);
    }],
    ['oauth', async () => {
        // 预留：未来接入 OAuth 2.1 / OIDC Bearer JWT 验签时在此实现，下游 MCP 模块零改动
        return null;
    }]
]);

/**
 * 注册或覆盖 MCP 鉴权策略（供 OAuth2/内部网关等后续扩展使用）
 * @param {string} name
 * @param {(req: ApiRequest, rawToken: string, clientIp: string) => Promise<McpAuthContext|null>|McpAuthContext|null} handler
 */
export function registerMcpAuthStrategy(name, handler) {
    if (!name || typeof handler !== 'function') {
        throw new Error('Invalid MCP auth strategy registration.');
    }
    authStrategies.set(String(name), handler);
}

/**
 * 统一执行 MCP 请求鉴权与模块级 accessGuard 校验
 * @param {ApiRequest} req
 * @param {McpAuthConfig} [authConfig={}]
 * @returns {Promise<{ status: 'ok', authCtx: McpAuthContext } | { status: 'unauthorized' | 'forbidden', message: string }>}
 */
export async function authenticateMcpRequest(req, authConfig = {}) {
    const clientIp = getRequestRealIp(req);
    let authCtx = null;

    if (typeof authConfig?.authenticate === 'function') {
        const customResult = await authConfig.authenticate(req);
        if (customResult) {
            authCtx = normalizeAuthContext(customResult, 'custom', clientIp);
        }
    } else {
        const rawToken = extractBearerToken(req);
        if (rawToken) {
            const strategies = Array.isArray(authConfig?.strategies) && authConfig.strategies.length > 0
                ? authConfig.strategies
                : ['pat'];
            for (const strategyName of strategies) {
                const verifier = authStrategies.get(strategyName);
                if (!verifier) continue;
                const verified = await verifier(req, rawToken, clientIp);
                if (verified) {
                    authCtx = normalizeAuthContext(verified, strategyName, clientIp);
                    break;
                }
            }
        }
    }

    if (!authCtx) {
        return {
            status: 'unauthorized',
            message: 'Unauthorized: invalid or missing MCP bearer token.'
        };
    }

    if (authConfig?.requiredPermissions && !hasAllPermissions(authCtx.scopes, authConfig.requiredPermissions)) {
        return {
            status: 'forbidden',
            message: 'Forbidden: current token lacks required permission(s) for this MCP module.'
        };
    }

    if (typeof authConfig?.accessGuard === 'function') {
        let allowed = false;
        try {
            allowed = Boolean(await authConfig.accessGuard(authCtx, req));
        } catch (err) {
            __log?.error?.('[MCPAuth] accessGuard threw an error:', err);
            allowed = false;
        }
        if (!allowed) {
            return {
                status: 'forbidden',
                message: 'Forbidden: current token is not permitted to access this MCP module.'
            };
        }
    }

    return {
        status: 'ok',
        authCtx
    };
}
