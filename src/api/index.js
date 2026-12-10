import { importFolderScripts } from '#utils/importUtil.js';
import { getConnections, storeConnection } from '#modules/socket/wsStorage.js';
import { buildMcpApiMappings, loadMcpModules } from '#core/mcp/mcpRegistry.js';
import { shutdownHook, SHUTDOWN_PRIORITY } from '#core/infra/shutdownHook.js';
import { apiServer } from './apiServer.js';

/**
 * @typedef {import('#types/socketTypes.d.ts').ServerStartOptions} ServerStartOptions
 */

/**
 * 自动扫描并加载 `@/src/api/guards` 目录下的业务扩展准入守卫
 * 各守卫通过自身业务配置或 `enabled()` 动态控制启停，支持热重载
 * @returns {Promise<Array<import('#types/lifecycleTypes.d.ts').ApiGuardModule>>}
 */
async function getApiGuards() {
    const guards = [];
    return importFolderScripts('@/src/api/guards', false, (module, name) => {
        const m = module.default;
        if (!m || (typeof m.check !== 'function' && typeof m.compile !== 'function')) {
            return;
        }
        guards.push({
            ...m,
            name: m.name || name,
            order: m.order ?? 0
        });
    }).then(() => guards
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        .map((guard) => {
            __log.info(`[Server] Loaded Custom Guard [order=${guard.order}]: ${guard.name}`);
            return guard;
        }));
}

/**
 * 自动扫描并加载 `@/src/api/sockets` 目录下的所有 WebSocket 频道
 * @returns {Promise<import('#modules/socket/wsStorage.js').WSServerConnection[]>}
 */
async function getSocketChannels() {
    const disabledSockets = Array.from(__env.get('socket.disabled', []));
    return importFolderScripts('@/src/api/sockets', true, (module, name) => {
        disabledSockets.includes(name) || storeConnection(module.default);
    }).then(() => getConnections());
}

/**
 * 启动 API Web 服务（加载业务守卫、转换器/拦截器、路由映射、MCP 与 WebSocket 频道）
 * @param {ServerStartOptions} [options={}] - 服务启动附加配置
 * @returns {Promise<void>}
 */
export async function startServer(options = {}) {
    const instance = apiServer;
    if (instance.ready()) return Promise.resolve();
    instance.initialize(options);

    const apiGuards = await getApiGuards();
    instance.addGuards(apiGuards);
    if (__isNotEmptyArray(options.guards)) {
        instance.addGuards(options.guards);
    }
    if (__isNotEmptyArray(options.interceptors)) {
        instance.addInterceptors(options.interceptors);
    }
    if (options.messageConverters && typeof options.messageConverters === 'object') {
        for (const [mime, converter] of Object.entries(options.messageConverters)) {
            instance.registerMessageConverter(mime, converter);
        }
    }

    await importFolderScripts('@/src/api/routes', true, (mapping) => instance.addApiMapping(mapping.default));
    await loadMcpModules('@/src/api/mcp');
    instance.addApiMapping(buildMcpApiMappings());
    if (__isNotEmptyArray(options.apiMapping)) {
        options.apiMapping.forEach((mapping) => instance.addApiMapping(mapping.default));
    }

    const wsChannels = await getSocketChannels();
    instance.addWsChannels(wsChannels);
    await instance.start();

    // 「停止外部流量接单」属于最先执行的停机动作，与调度/重试的取消同阶段并发执行
    shutdownHook.add(() => instance.stop(), { name: 'HttpServerDrain', priority: SHUTDOWN_PRIORITY.FIRST });
}
