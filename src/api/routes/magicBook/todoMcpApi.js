import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { getRequestRealIp } from '#utils/requestUtil.js';
import { API_TOKEN_PREFIX } from '#modules/account/constants/apiTokenConst.js';
import apiTokenService from '#modules/account/service/apiTokenService.js';
import { createTodoMcpServer } from '#modules/magicBook/service/todoMcpService.js';

const { ALL } = apiMethodConst;

/**
 * 从标准 Authorization 头解析 Bearer 令牌
 * @param {ApiRequest} req
 * @returns {string}
 */
function extractBearerToken(req) {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    if (typeof authHeader !== 'string') return '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

/**
 * 统一 Bearer 鉴权入口：当前识别 mbt_ 前缀走多用户 PAT 校验，
 * 未来接入 OAuth 2.1 / OIDC 时只需在此追加非 mbt_ JWT 验签分支，下游 Tool 零改动。
 * @param {ApiRequest} req
 */
async function authenticateMcpRequest(req) {
    const rawToken = extractBearerToken(req);
    if (!rawToken) return null;

    if (rawToken.startsWith(API_TOKEN_PREFIX)) {
        const ip = getRequestRealIp(req);
        return apiTokenService.verifyApiToken(rawToken, ip);
    }

    // 预留：未来 OAuth 2.1 / OIDC Bearer JWT 校验扩展口
    return null;
}

function sendJsonRpcError(res, httpStatus, code, message, extraHeaders = {}) {
    if (res.headersSent || res.writableEnded) return;
    for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
    }
    res.status(httpStatus).json({
        jsonrpc: '2.0',
        error: { code, message },
        id: null
    });
}

/**
 * Magic Book Todo 远程 Streamable HTTP MCP 路由 (`/mcp/todo`)
 * 无状态单请求模式，支持 Antigravity / Claude Code / Cursor / VS Code 等标准 MCP 客户端直连
 */
export default defineRoutes({
    basePath: '/mcp',

    '/todo': {
        method: ALL,
        ignoreSecret: true,
        needAuth: false,
        ignoreReturn: true,
        ignoreReturnPrint: true,
        callback: async (/** @type {ApiRequest} */ req, /** @type {ApiResponse} */ res) => {
            res.__customPiped = true;

            const authCtx = await authenticateMcpRequest(req);
            if (!authCtx) {
                sendJsonRpcError(res, 401, -32001, 'Unauthorized: invalid or missing Magic Book API token.', {
                    'WWW-Authenticate': 'Bearer realm="magic-book-todo"'
                });
                return;
            }

            if (req.method !== 'POST') {
                sendJsonRpcError(res, 405, -32000, 'Method not allowed. Use POST for stateless MCP requests.', {
                    Allow: 'POST'
                });
                return;
            }

            const server = createTodoMcpServer(authCtx);
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                enableJsonResponse: true
            });

            res.on('close', () => {
                void transport.close().catch(() => {});
                void server.close().catch(() => {});
            });

            try {
                await server.connect(transport);
                await transport.handleRequest(req, res, req.body);
            } catch (err) {
                __log?.error?.('[TodoMCP] Failed to handle MCP request:', err);
                sendJsonRpcError(res, 500, -32603, 'Internal MCP server error.');
            }
        }
    }
});
