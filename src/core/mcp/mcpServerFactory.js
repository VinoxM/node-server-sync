import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * @typedef {import('#types/routeTypes.d.ts').ApiRequest} ApiRequest
 * @typedef {import('#types/mcpTypes.d.ts').McpAuthContext} McpAuthContext
 * @typedef {import('#types/mcpTypes.d.ts').McpToolContext} McpToolContext
 * @typedef {import('#types/mcpTypes.d.ts').McpModuleConfig} McpModuleConfig
 * @typedef {import('#types/mcpTypes.d.ts').McpGatewayConfig} McpGatewayConfig
 */

const RAW_MCP_RESULT_SYMBOL = Symbol('mcp.rawResult');

/**
 * 标记业务 handler 返回值为原生 MCP 协议结构（跳过自动 JSON 文本包装）
 * @template T
 * @param {T} result
 * @returns {T}
 */
export function rawMcpResult(result) {
    if (result && typeof result === 'object') {
        return Object.defineProperty({ ...result }, RAW_MCP_RESULT_SYMBOL, {
            value: true,
            enumerable: false
        });
    }
    return result;
}

/**
 * 将单字符串或数组形式的 scopes 归一化为去重数组
 * @param {string | string[] | undefined} scopes
 * @returns {string[]}
 */
export function normalizeRequiredScopes(scopes) {
    if (!scopes) return [];
    if (typeof scopes === 'string') {
        const clean = scopes.trim();
        return clean ? [clean] : [];
    }
    if (Array.isArray(scopes)) {
        return Array.from(new Set(scopes.map((s) => String(s || '').trim()).filter(Boolean)));
    }
    return [];
}

/**
 * 校验当前权限集是否满足所需全部 Scopes
 * @param {Set<string>} scopeSet
 * @param {string | string[] | undefined} requiredScopes
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function checkRequiredScopes(scopeSet, requiredScopes) {
    const required = normalizeRequiredScopes(requiredScopes);
    if (required.length === 0) {
        return { ok: true, missing: [] };
    }
    const missing = required.filter((scope) => !scopeSet.has(scope));
    return { ok: missing.length === 0, missing };
}

/**
 * 计算 Tool / Prompt 在聚合网关中的最终暴露名称
 * @param {McpModuleConfig} moduleConfig
 * @param {{ name: string, gatewayName?: string }} item
 * @param {string} [separator='_']
 * @returns {string}
 */
export function resolveGatewayItemName(moduleConfig, item, separator = '_') {
    if (item.gatewayName && String(item.gatewayName).trim()) {
        return String(item.gatewayName).trim();
    }
    if (moduleConfig.gatewayPrefix === false) {
        return item.name;
    }
    const namespace = String(moduleConfig.namespace || moduleConfig.endpoint || moduleConfig.name).trim();
    return `${namespace}${separator}${item.name}`;
}

/**
 * 构造只读运行时上下文
 * @param {McpAuthContext} authCtx
 * @param {string} moduleName
 * @param {boolean} isGateway
 * @param {ApiRequest} req
 * @returns {McpToolContext}
 */
function buildToolContext(authCtx, moduleName, isGateway, req) {
    const roles = Object.freeze([...(authCtx.roles || [])]);
    return Object.freeze({
        auth: Object.freeze({
            ...authCtx,
            roles,
            scopes: Object.freeze([...(authCtx.scopes || [])])
        }),
        uid: authCtx.uid ?? null,
        roles,
        deviceId: authCtx.deviceId,
        clientIp: authCtx.clientIp,
        moduleName,
        isGateway,
        req
    });
}

function formatToolSuccessResult(data) {
    if (data && typeof data === 'object' && data[RAW_MCP_RESULT_SYMBOL]) {
        return { ...data };
    }
    const text = typeof data === 'string' ? data : JSON.stringify(data ?? null, null, 2);
    return {
        content: [{ type: 'text', text }]
    };
}

function formatResourceSuccessResult(uri, mimeType, data) {
    if (data && typeof data === 'object' && data[RAW_MCP_RESULT_SYMBOL]) {
        return { ...data };
    }
    if (data && typeof data === 'object' && Array.isArray(data.contents)) {
        return data;
    }
    const text = typeof data === 'string' ? data : JSON.stringify(data ?? null, null, 2);
    return {
        contents: [{
            uri: uri instanceof URL ? uri.href : String(uri),
            mimeType: mimeType || 'application/json',
            text
        }]
    };
}

function formatPromptSuccessResult(data) {
    if (data && typeof data === 'object' && data[RAW_MCP_RESULT_SYMBOL]) {
        return { ...data };
    }
    if (data && typeof data === 'object' && Array.isArray(data.messages)) {
        return data;
    }
    const text = typeof data === 'string' ? data : JSON.stringify(data ?? null, null, 2);
    return {
        messages: [{
            role: 'user',
            content: { type: 'text', text }
        }]
    };
}

function formatScopeDeniedText(missing) {
    if (missing.length === 1) {
        return `Permission denied: current API token lacks required scope '${missing[0]}'.`;
    }
    return `Permission denied: current API token lacks required scopes: ${missing.map((s) => `'${s}'`).join(', ')}.`;
}

/**
 * 将单个模块的 Tools / Resources / Prompts 注册到目标 McpServer 实例
 * @param {McpServer} server
 * @param {McpModuleConfig} moduleConfig
 * @param {McpAuthContext} authCtx
 * @param {ApiRequest} req
 * @param {{ isGateway: boolean, hideUnauthorized: boolean, toolNameSeparator: string }} options
 */
function registerModulePrimitives(server, moduleConfig, authCtx, req, options) {
    const { isGateway, hideUnauthorized, toolNameSeparator } = options;
    const scopeSet = new Set(authCtx.scopes || []);
    const ctx = buildToolContext(authCtx, moduleConfig.name, isGateway, req);
    const logScope = isGateway ? `gateway/${moduleConfig.endpoint}` : moduleConfig.endpoint;

    // 1. Tools
    for (const tool of moduleConfig.tools || []) {
        const scopeCheck = checkRequiredScopes(scopeSet, tool.scopes);
        if (hideUnauthorized && !scopeCheck.ok) {
            continue;
        }
        const registeredName = isGateway
            ? resolveGatewayItemName(moduleConfig, tool, toolNameSeparator)
            : tool.name;

        const hasInputSchema = tool.inputSchema !== undefined;
        const toolConfig = {
            ...(tool.title ? { title: tool.title } : {}),
            description: tool.description,
            ...(hasInputSchema ? { inputSchema: tool.inputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {})
        };

        const executeTool = async (args) => {
            const runtimeCheck = checkRequiredScopes(scopeSet, tool.scopes);
            if (!runtimeCheck.ok) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: formatScopeDeniedText(runtimeCheck.missing) }]
                };
            }
            const startedAt = Date.now();
            try {
                const data = await tool.handler(args || {}, ctx);
                __log?.info?.(`[MCP] [${logScope}] tool=${registeredName} uid=${ctx.uid ?? '-'} token=${authCtx.tokenPrefix || '-'} status=ok cost=${Date.now() - startedAt}ms`);
                return formatToolSuccessResult(data);
            } catch (err) {
                const cost = Date.now() - startedAt;
                if (err?.msg) {
                    __log?.info?.(`[MCP] [${logScope}] tool=${registeredName} uid=${ctx.uid ?? '-'} token=${authCtx.tokenPrefix || '-'} status=biz_err cost=${cost}ms`);
                    return {
                        isError: true,
                        content: [{ type: 'text', text: String(err.msg) }]
                    };
                }
                __log?.error?.(`[MCP] [${logScope}] Unexpected error in tool '${registeredName}' (cost=${cost}ms):`, err);
                return {
                    isError: true,
                    content: [{ type: 'text', text: `Internal server error while executing tool '${registeredName}'.` }]
                };
            }
        };

        server.registerTool(
            registeredName,
            toolConfig,
            hasInputSchema
                ? (args) => executeTool(args)
                : () => executeTool({})
        );
    }

    // 2. Resources
    for (const resource of moduleConfig.resources || []) {
        const scopeCheck = checkRequiredScopes(scopeSet, resource.scopes);
        if (hideUnauthorized && !scopeCheck.ok) {
            continue;
        }
        const isStaticUri = typeof resource.uri === 'string';
        const resourceName = isGateway
            ? resolveGatewayItemName(moduleConfig, resource, toolNameSeparator)
            : resource.name;
        const metadata = {
            ...(resource.title ? { title: resource.title } : {}),
            ...(resource.description ? { description: resource.description } : {}),
            ...(resource.mimeType ? { mimeType: resource.mimeType } : {})
        };

        const executeResource = async (uri, variables) => {
            const runtimeCheck = checkRequiredScopes(scopeSet, resource.scopes);
            if (!runtimeCheck.ok) {
                throw new Error(formatScopeDeniedText(runtimeCheck.missing));
            }
            const startedAt = Date.now();
            try {
                const data = await resource.handler(uri, variables || {}, ctx);
                __log?.info?.(`[MCP] [${logScope}] resource=${resourceName} uid=${ctx.uid ?? '-'} token=${authCtx.tokenPrefix || '-'} status=ok cost=${Date.now() - startedAt}ms`);
                return formatResourceSuccessResult(uri, resource.mimeType, data);
            } catch (err) {
                const cost = Date.now() - startedAt;
                if (err?.msg) {
                    __log?.info?.(`[MCP] [${logScope}] resource=${resourceName} uid=${ctx.uid ?? '-'} token=${authCtx.tokenPrefix || '-'} status=biz_err cost=${cost}ms`);
                    throw new Error(String(err.msg));
                }
                __log?.error?.(`[MCP] [${logScope}] Unexpected error in resource '${resourceName}' (cost=${cost}ms):`, err);
                throw new Error(`Internal server error while reading resource '${resourceName}'.`);
            }
        };

        server.registerResource(
            resourceName,
            resource.uri,
            metadata,
            isStaticUri
                ? (uri) => executeResource(uri, {})
                : (uri, variables) => executeResource(uri, variables)
        );
    }

    // 3. Prompts
    for (const prompt of moduleConfig.prompts || []) {
        const scopeCheck = checkRequiredScopes(scopeSet, prompt.scopes);
        if (hideUnauthorized && !scopeCheck.ok) {
            continue;
        }
        const registeredName = isGateway
            ? resolveGatewayItemName(moduleConfig, prompt, toolNameSeparator)
            : prompt.name;
        const hasArgsSchema = prompt.argsSchema !== undefined;
        const promptConfig = {
            ...(prompt.title ? { title: prompt.title } : {}),
            ...(prompt.description ? { description: prompt.description } : {}),
            ...(hasArgsSchema ? { argsSchema: prompt.argsSchema } : {})
        };

        const executePrompt = async (args) => {
            const runtimeCheck = checkRequiredScopes(scopeSet, prompt.scopes);
            if (!runtimeCheck.ok) {
                throw new Error(formatScopeDeniedText(runtimeCheck.missing));
            }
            const startedAt = Date.now();
            try {
                const data = await prompt.handler(args || {}, ctx);
                __log?.info?.(`[MCP] [${logScope}] prompt=${registeredName} uid=${ctx.uid ?? '-'} token=${authCtx.tokenPrefix || '-'} status=ok cost=${Date.now() - startedAt}ms`);
                return formatPromptSuccessResult(data);
            } catch (err) {
                const cost = Date.now() - startedAt;
                if (err?.msg) {
                    __log?.info?.(`[MCP] [${logScope}] prompt=${registeredName} uid=${ctx.uid ?? '-'} token=${authCtx.tokenPrefix || '-'} status=biz_err cost=${cost}ms`);
                    throw new Error(String(err.msg));
                }
                __log?.error?.(`[MCP] [${logScope}] Unexpected error in prompt '${registeredName}' (cost=${cost}ms):`, err);
                throw new Error(`Internal server error while rendering prompt '${registeredName}'.`);
            }
        };

        server.registerPrompt(
            registeredName,
            promptConfig,
            hasArgsSchema
                ? (args) => executePrompt(args)
                : () => executePrompt({})
        );
    }
}

/**
 * 为单个 MCP 模块构造绑定当前请求鉴权上下文的无状态 McpServer 实例
 * @param {McpModuleConfig} moduleConfig
 * @param {McpAuthContext} authCtx
 * @param {ApiRequest} req
 * @returns {McpServer}
 */
export function createModuleMcpServer(moduleConfig, authCtx, req) {
    const capabilities = {
        tools: {},
        ...((moduleConfig.resources || []).length > 0 ? { resources: {} } : {}),
        ...((moduleConfig.prompts || []).length > 0 ? { prompts: {} } : {})
    };
    const server = new McpServer({
        name: moduleConfig.name,
        version: moduleConfig.version || '1.0.0'
    }, { capabilities });

    registerModulePrimitives(server, moduleConfig, authCtx, req, {
        isGateway: false,
        hideUnauthorized: Boolean(moduleConfig.hideUnauthorized),
        toolNameSeparator: '_'
    });

    return server;
}

/**
 * 为聚合网关构造动态聚合多模块的无状态 McpServer 实例
 * @param {McpGatewayConfig} gatewayConfig
 * @param {McpModuleConfig[]} eligibleModules
 * @param {McpAuthContext} authCtx
 * @param {ApiRequest} req
 * @returns {McpServer}
 */
export function createGatewayMcpServer(gatewayConfig, eligibleModules, authCtx, req) {
    const hasResources = eligibleModules.some((m) => (m.resources || []).length > 0);
    const hasPrompts = eligibleModules.some((m) => (m.prompts || []).length > 0);
    const server = new McpServer({
        name: gatewayConfig.name || 'node-server-mcp',
        version: gatewayConfig.version || '1.0.0'
    }, {
        capabilities: {
            tools: {},
            ...(hasResources ? { resources: {} } : {}),
            ...(hasPrompts ? { prompts: {} } : {})
        }
    });

    const hideUnauthorized = gatewayConfig.hideUnauthorized !== false;
    const toolNameSeparator = gatewayConfig.toolNameSeparator || '_';

    for (const moduleConfig of eligibleModules) {
        registerModulePrimitives(server, moduleConfig, authCtx, req, {
            isGateway: true,
            hideUnauthorized,
            toolNameSeparator
        });
    }

    return server;
}
