import { importFolderScripts } from '#utils/importUtil.js';
import { checkRequestAccessRules } from '#utils/hostMatchUtil.js';
import { hasAllPermissions, normalizePermissionRequirement } from '#modules/account/utils/rbacUtil.js';
import {
    createGatewayMcpServer,
    createModuleMcpServer,
    resolveGatewayItemName
} from './mcpServerFactory.js';
import { buildMcpRouteConfig, createMcpHttpHandler } from './mcpHttpAdapter.js';

/**
 * @typedef {import('#types/routeTypes.d.ts').ApiRequest} ApiRequest
 * @typedef {import('#types/routeTypes.d.ts').ApiRouteModule} ApiRouteModule
 * @typedef {import('#types/mcpTypes.d.ts').McpAuthContext} McpAuthContext
 * @typedef {import('#types/mcpTypes.d.ts').McpModuleConfig} McpModuleConfig
 * @typedef {import('#types/mcpTypes.d.ts').McpGatewayConfig} McpGatewayConfig
 */

const ENDPOINT_REGEX = /^[a-z0-9][a-z0-9-]*$/;

/** @type {Map<string, McpModuleConfig>} endpoint -> moduleConfig */
const registeredModules = new Map();

/**
 * 校验单个 MCP 模块配置合法性（Fail-Fast）
 * @param {McpModuleConfig} config
 */
function validateModuleConfig(config) {
    if (!config || typeof config !== 'object') {
        throw new Error('[MCPRegistry] MCP module config must be an object.');
    }
    const name = String(config.name || '').trim();
    const endpoint = String(config.endpoint || '').trim();
    if (!name) {
        throw new Error('[MCPRegistry] MCP module "name" is required.');
    }
    if (!endpoint || !ENDPOINT_REGEX.test(endpoint)) {
        throw new Error(`[MCPRegistry] MCP module "${name}" has invalid endpoint "${endpoint}" (expected /^[a-z0-9][a-z0-9-]*$/).`);
    }
    if (registeredModules.has(endpoint)) {
        throw new Error(`[MCPRegistry] Duplicate MCP module endpoint "/mcp/${endpoint}".`);
    }

    const assertUnique = (items, kind, keySelector) => {
        const seen = new Set();
        for (const item of items || []) {
            const key = keySelector(item);
            if (!key) {
                throw new Error(`[MCPRegistry] MCP module "${name}" contains a ${kind} without valid identifier.`);
            }
            if (seen.has(key)) {
                throw new Error(`[MCPRegistry] Duplicate ${kind} "${key}" in MCP module "${name}".`);
            }
            seen.add(key);
        }
    };

    assertUnique(config.tools, 'tool', (t) => String(t?.name || '').trim());
    assertUnique(config.prompts, 'prompt', (p) => String(p?.name || '').trim());
    assertUnique(config.resources, 'resource', (r) => {
        if (typeof r?.uri === 'string') return r.uri.trim();
        return String(r?.name || '').trim();
    });
}

/**
 * 注册单个 MCP 模块到全局注册表
 * @param {McpModuleConfig} config
 * @returns {McpModuleConfig}
 */
export function registerMcpModule(config) {
    validateModuleConfig(config);
    const normalized = {
        ...config,
        name: String(config.name).trim(),
        endpoint: String(config.endpoint).trim(),
        namespace: String(config.namespace || config.endpoint).trim(),
        version: config.version || '1.0.0',
        realm: config.realm || String(config.name).trim(),
        includeInGateway: config.includeInGateway !== false,
        gatewayPrefix: config.gatewayPrefix !== false,
        hideUnauthorized: Boolean(config.hideUnauthorized),
        tools: Array.isArray(config.tools) ? config.tools : [],
        resources: Array.isArray(config.resources) ? config.resources : [],
        prompts: Array.isArray(config.prompts) ? config.prompts : []
    };
    registeredModules.set(normalized.endpoint, normalized);
    return normalized;
}

/**
 * 获取全部已注册的 MCP 模块
 * @returns {McpModuleConfig[]}
 */
export function getMcpModules() {
    return Array.from(registeredModules.values());
}

/**
 * 按 endpoint 获取指定 MCP 模块
 * @param {string} endpoint
 * @returns {McpModuleConfig | undefined}
 */
export function getMcpModule(endpoint) {
    return registeredModules.get(endpoint);
}

/**
 * 清空 MCP 模块注册表（供单元测试隔离使用）
 */
export function clearMcpRegistry() {
    registeredModules.clear();
}

/**
 * 读取并合并聚合网关配置
 * @param {McpGatewayConfig} [overrides={}]
 * @returns {Required<Pick<McpGatewayConfig, 'enable' | 'path' | 'name' | 'version' | 'realm' | 'toolNameSeparator' | 'hideUnauthorized'>> & McpGatewayConfig}
 */
export function resolveGatewayConfig(overrides = {}) {
    const envGateway = __env?.get?.('mcp.gateway', {}) || {};
    const merged = { ...envGateway, ...overrides };
    const rawPath = String(merged.path || '/mcp').trim();
    const normalizedPath = rawPath.startsWith('/') ? rawPath.replace(/\/+$/, '') || '/mcp' : `/${rawPath}`;
    return {
        enable: merged.enable !== false,
        path: normalizedPath,
        name: merged.name || 'node-server-mcp',
        version: merged.version || '1.0.0',
        realm: merged.realm || merged.name || 'node-server-mcp',
        toolNameSeparator: merged.toolNameSeparator || '_',
        hideUnauthorized: merged.hideUnauthorized !== false,
        auth: merged.auth || { strategies: ['pat'] },
        allowCIDR: merged.allowCIDR,
        allowHosts: merged.allowHosts,
        bodyLimit: merged.bodyLimit
    };
}

/**
 * 启动期校验参与聚合网关的所有模块是否存在最终命名冲突
 * @param {McpModuleConfig[]} modules
 * @param {string} separator
 */
export function validateGatewayCollisions(modules, separator = '_') {
    const toolOwners = new Map();
    const promptOwners = new Map();
    const resourceUriOwners = new Map();

    for (const mod of modules) {
        if (mod.includeInGateway === false) continue;

        for (const tool of mod.tools || []) {
            const finalName = resolveGatewayItemName(mod, tool, separator);
            if (toolOwners.has(finalName)) {
                throw new Error(
                    `[MCPRegistry] Gateway tool name collision "${finalName}" between modules "${toolOwners.get(finalName)}" and "${mod.name}".`
                );
            }
            toolOwners.set(finalName, mod.name);
        }

        for (const prompt of mod.prompts || []) {
            const finalName = resolveGatewayItemName(mod, prompt, separator);
            if (promptOwners.has(finalName)) {
                throw new Error(
                    `[MCPRegistry] Gateway prompt name collision "${finalName}" between modules "${promptOwners.get(finalName)}" and "${mod.name}".`
                );
            }
            promptOwners.set(finalName, mod.name);
        }

        for (const resource of mod.resources || []) {
            if (typeof resource.uri === 'string') {
                const uri = resource.uri.trim();
                if (resourceUriOwners.has(uri)) {
                    throw new Error(
                        `[MCPRegistry] Gateway resource URI collision "${uri}" between modules "${resourceUriOwners.get(uri)}" and "${mod.name}".`
                    );
                }
                resourceUriOwners.set(uri, mod.name);
            }
        }
    }
}

/**
 * 判定单个模块在当前聚合网关请求下是否具备准入资格
 * @param {McpModuleConfig} moduleConfig
 * @param {McpAuthContext} authCtx
 * @param {ApiRequest} req
 * @returns {Promise<boolean>}
 */
export async function isModuleEligibleForGateway(moduleConfig, authCtx, req) {
    if (moduleConfig.includeInGateway === false) {
        return false;
    }

    // 1. 鉴权策略兼容性校验：使用自定义 authenticate 的模块不自动进入标准聚合网关
    if (typeof moduleConfig.auth?.authenticate === 'function') {
        return false;
    }
    const allowedStrategies = Array.isArray(moduleConfig.auth?.strategies) && moduleConfig.auth.strategies.length > 0
        ? moduleConfig.auth.strategies
        : ['pat'];
    if (!allowedStrategies.includes(authCtx.strategy)) {
        return false;
    }

    // 2. 网络边界（allowCIDR / allowHosts）校验：防止公网请求经 /mcp 越权访问内网运维模块
    const netCheck = checkRequestAccessRules(req, {
        allowHosts: moduleConfig.allowHosts,
        allowCIDR: moduleConfig.allowCIDR
    });
    if (!netCheck.allowed) {
        return false;
    }

    // 2.5 模块级权限点门禁校验：防止无权用户在聚合网关中看到受控运维模块
    const requiredPerms = normalizePermissionRequirement(
        moduleConfig.requiredPermissions ?? moduleConfig.auth?.requiredPermissions
    );
    if (requiredPerms.length > 0 && !hasAllPermissions(authCtx.scopes, requiredPerms)) {
        return false;
    }

    // 3. 模块级二次准入校验 accessGuard
    if (typeof moduleConfig.auth?.accessGuard === 'function') {
        try {
            const passed = await moduleConfig.auth.accessGuard(authCtx, req);
            if (!passed) return false;
        } catch (err) {
            __log?.error?.(`[MCPRegistry] Module "${moduleConfig.name}" accessGuard failed in gateway:`, err);
            return false;
        }
    }

    return true;
}

/**
 * 自动扫描并加载指定目录（默认 `@/src/api/mcp`）下的全部 MCP 模块
 * @param {string} [folder='@/src/api/mcp']
 * @returns {Promise<McpModuleConfig[]>}
 */
export async function loadMcpModules(folder = '@/src/api/mcp') {
    const disabledList = Array.from(__env?.get?.('mcp.disabled', []) || []);
    await importFolderScripts(folder, true, (module, fileName) => {
        const conf = module?.default;
        if (!conf || typeof conf !== 'object') return;
        if (conf.disabled || disabledList.includes(fileName) || disabledList.includes(conf.endpoint)) {
            __log?.info?.(`[MCP] Skipped disabled MCP module: ${conf.name || fileName}`);
            return;
        }
        const registered = registerMcpModule(conf);
        __log?.info?.(`[MCP] Loaded MCP module: ${registered.name} (/mcp/${registered.endpoint})`);
    });
    return getMcpModules();
}

/**
 * 基于已注册模块构建全部独立端点 (`/mcp/<endpoint>`) 与聚合网关 (`/mcp`) 路由映射
 * @param {McpGatewayConfig} [gatewayOverrides={}]
 * @returns {ApiRouteModule}
 */
export function buildMcpApiMappings(gatewayOverrides = {}) {
    const modules = getMcpModules();
    const gatewayConfig = resolveGatewayConfig(gatewayOverrides);
    const routeModule = { basePath: '' };

    // 1. 为每个模块构建显式独立路由 `/mcp/<endpoint>`
    for (const mod of modules) {
        const routePath = `/mcp/${mod.endpoint}`;
        if (gatewayConfig.enable && routePath === gatewayConfig.path) {
            throw new Error(`[MCPRegistry] Module route "${routePath}" conflicts with gateway path "${gatewayConfig.path}".`);
        }
        const moduleRequiredPerms = normalizePermissionRequirement(
            mod.requiredPermissions ?? mod.auth?.requiredPermissions
        );
        const effectiveAuth = moduleRequiredPerms.length > 0
            ? { ...(mod.auth || {}), requiredPermissions: moduleRequiredPerms }
            : mod.auth;
        const handler = createMcpHttpHandler({
            realm: mod.realm,
            auth: effectiveAuth,
            logTag: mod.endpoint,
            createServer: (authCtx, req) => createModuleMcpServer(mod, authCtx, req)
        });
        routeModule[routePath] = buildMcpRouteConfig(handler, {
            allowCIDR: mod.allowCIDR,
            allowHosts: mod.allowHosts,
            bodyLimit: mod.bodyLimit
        });
    }

    // 2. 若启用聚合网关，执行冲突校验并挂载聚合路由（默认 `/mcp`）
    if (gatewayConfig.enable) {
        validateGatewayCollisions(modules, gatewayConfig.toolNameSeparator);
        const gatewayHandler = createMcpHttpHandler({
            realm: gatewayConfig.realm,
            auth: gatewayConfig.auth,
            logTag: 'gateway',
            createServer: async (authCtx, req) => {
                const eligible = [];
                for (const mod of modules) {
                    if (await isModuleEligibleForGateway(mod, authCtx, req)) {
                        eligible.push(mod);
                    }
                }
                return createGatewayMcpServer(gatewayConfig, eligible, authCtx, req);
            }
        });
        routeModule[gatewayConfig.path] = buildMcpRouteConfig(gatewayHandler, {
            allowCIDR: gatewayConfig.allowCIDR,
            allowHosts: gatewayConfig.allowHosts,
            bodyLimit: gatewayConfig.bodyLimit
        });
    }

    return routeModule;
}
