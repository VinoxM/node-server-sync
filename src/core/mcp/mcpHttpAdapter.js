import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { authenticateMcpRequest } from './mcpAuth.js';

/**
 * @typedef {import('#types/routeTypes.d.ts').ApiRequest} ApiRequest
 * @typedef {import('#types/routeTypes.d.ts').ApiResponse} ApiResponse
 * @typedef {import('#types/routeTypes.d.ts').ApiRouteConfig} ApiRouteConfig
 * @typedef {import('#types/mcpTypes.d.ts').McpAuthConfig} McpAuthConfig
 * @typedef {import('#types/mcpTypes.d.ts').McpAuthContext} McpAuthContext
 */

const { ALL } = apiMethodConst;

/**
 * 幂等发送标准 JSON-RPC 2.0 错误响应
 * @param {ApiResponse} res
 * @param {number} httpStatus
 * @param {number} code
 * @param {string} message
 * @param {Record<string, string>} [extraHeaders={}]
 */
export function sendJsonRpcError(res, httpStatus, code, message, extraHeaders = {}) {
    if (!res || res.headersSent || res.writableEnded) return;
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
 * 构造无状态 Streamable HTTP MCP 请求处理器
 * @param {{
 *   realm: string,
 *   auth?: McpAuthConfig,
 *   logTag: string,
 *   createServer: (authCtx: McpAuthContext, req: ApiRequest) => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer | Promise<import('@modelcontextprotocol/sdk/server/mcp.js').McpServer>
 * }} options
 * @returns {(req: ApiRequest, res: ApiResponse) => Promise<void>}
 */
export function createMcpHttpHandler({ realm, auth = {}, logTag, createServer }) {
    return async (req, res) => {
        res.__customPiped = true;

        const authResult = await authenticateMcpRequest(req, auth);
        if (authResult.status === 'unauthorized') {
            sendJsonRpcError(res, 401, -32001, authResult.message, {
                'WWW-Authenticate': `Bearer realm="${realm}"`
            });
            return;
        }
        if (authResult.status === 'forbidden') {
            sendJsonRpcError(res, 403, -32003, authResult.message);
            return;
        }

        if (req.method !== 'POST') {
            sendJsonRpcError(res, 405, -32000, 'Method not allowed. Use POST for stateless MCP requests.', {
                Allow: 'POST'
            });
            return;
        }

        let server = null;
        let transport = null;

        try {
            server = await createServer(authResult.authCtx, req);
            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                enableJsonResponse: true
            });

            res.on('close', () => {
                void transport?.close?.().catch(() => {});
                void server?.close?.().catch(() => {});
            });

            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (err) {
            __log?.error?.(`[MCP:${logTag}] Failed to handle MCP request:`, err);
            void transport?.close?.().catch(() => {});
            void server?.close?.().catch(() => {});
            sendJsonRpcError(res, 500, -32603, 'Internal MCP server error.');
        }
    };
}

/**
 * 将 MCP HTTP 处理器封装为符合 apiServer.js 规范的 ApiRouteConfig
 * @param {(req: ApiRequest, res: ApiResponse) => Promise<void>} handler
 * @param {{ allowCIDR?: string[], allowHosts?: string[], bodyLimit?: number }} [routeOptions={}]
 * @returns {ApiRouteConfig}
 */
export function buildMcpRouteConfig(handler, routeOptions = {}) {
    return {
        method: ALL,
        ignoreSecret: true,
        needAuth: false,
        ignoreReturn: true,
        ignoreReturnPrint: true,
        ...(Array.isArray(routeOptions.allowCIDR) && routeOptions.allowCIDR.length > 0 ? { allowCIDR: routeOptions.allowCIDR } : {}),
        ...(Array.isArray(routeOptions.allowHosts) && routeOptions.allowHosts.length > 0 ? { allowHosts: routeOptions.allowHosts } : {}),
        ...(routeOptions.bodyLimit ? { bodyLimit: routeOptions.bodyLimit } : {}),
        callback: handler
    };
}
