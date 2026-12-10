import { HttpKernel } from '#http';
import { defaultAuthEngine } from './core/authEngine.js';
import { installNodeServerPlugins } from './core/plugins/index.js';

/**
 * node-server 宿主 API 服务外观类（基于纯净 HttpKernel + node-server 专属插件组合）
 * 保持与既有入口及单元测试的完全兼容
 */
export class ApiServer {
    /** @type {ApiServer} 单例实例 */
    static instance = new ApiServer();

    /** @type {HttpKernel} */
    #kernel = new HttpKernel();

    /** @type {boolean} */
    #pluginsInstalled = false;

    /** @type {import('./core/authEngine.js').AuthEngine} */
    #authEngine = defaultAuthEngine;

    /** @type {'off' | 'warn' | 'strict' | undefined} */
    #authAuditMode = undefined;

    /** @type {Array<{ channel: string, path: string, server: import('ws').WebSocketServer }>} */
    #wsChannels = [];

    constructor() {
    }

    /**
     * 初始化服务器配置（读取环境配置中的端口、跨域及可选鉴权引擎/审计模式覆盖）
     * @param {{
     *   port?: number,
     *   cors?: boolean | object,
     *   logger?: import('#types/lifecycleTypes.d.ts').HttpKernelLogger,
     *   authEngine?: import('./core/authEngine.js').AuthEngine,
     *   authAuditMode?: 'off' | 'warn' | 'strict',
     *   messageConverters?: import('#http/messageConverters.js').MessageConverterRegistry
     * }} [options={}]
     */
    initialize(options = {}) {
        if (this.#kernel.ready()) return;
        const envServer = typeof __env?.get === 'function' ? __env.get('server', {}) : {};
        const logger = options.logger || (typeof globalThis.__log === 'object' && globalThis.__log ? globalThis.__log : console);
        this.#kernel.configure({
            port: options.port !== undefined ? options.port : (envServer?.port ?? 8082),
            cors: options.cors !== undefined ? options.cors : Boolean(envServer?.cors),
            logger,
            messageConverters: options.messageConverters
        });
        if (options.authEngine) {
            this.#authEngine = options.authEngine;
        }
        if (options.authAuditMode) {
            this.#authAuditMode = options.authAuditMode;
        }
    }

    #installHostPluginsOnce() {
        if (this.#pluginsInstalled) return;
        this.#pluginsInstalled = true;
        const logger = typeof globalThis.__log === 'object' && globalThis.__log ? globalThis.__log : console;
        this.#kernel.configure({ logger });
        installNodeServerPlugins(this.#kernel, {
            authEngine: this.#authEngine,
            authAuditMode: this.#authAuditMode,
            wsChannels: this.#wsChannels
        });
    }

    getKernel() {
        return this.#kernel;
    }

    getHttpServer() {
        return this.#kernel.getHttpServer();
    }

    getListeningAddress() {
        return this.#kernel.getListeningAddress();
    }

    getAuthEngine() {
        return this.#authEngine;
    }

    getMessageConverters() {
        return this.#kernel.getMessageConverters();
    }

    registerMessageConverter(mimeType, converter) {
        this.#kernel.registerMessageConverter(mimeType, converter);
        return this;
    }

    addGuard(guard) {
        this.#kernel.addGuard(guard);
        return this;
    }

    addGuards(guards) {
        this.#kernel.addGuards(guards);
        return this;
    }

    addInterceptor(interceptor) {
        this.#kernel.addInterceptor(interceptor);
        return this;
    }

    addInterceptors(interceptors) {
        this.#kernel.addInterceptors(interceptors);
        return this;
    }

    addApiMapping(mapping) {
        this.#kernel.addRoutes(mapping);
        return this;
    }

    addWsChannels(wsChannels) {
        if (this.#pluginsInstalled || !Array.isArray(wsChannels) || wsChannels.length === 0) return;
        this.#wsChannels.push(...wsChannels);
    }

    getApiMappings() {
        return this.#kernel.getRouteMappings();
    }

    getCompiledRoutes() {
        return this.#kernel.getCompiledRoutes();
    }

    ready() {
        return this.#kernel.ready();
    }

    draining() {
        return this.#kernel.draining();
    }

    async start() {
        this.#installHostPluginsOnce();
        await this.#kernel.start();
    }

    async stop(options = {}) {
        await this.#kernel.stop(options);
    }
}

/** API 服务单例实例 */
export const apiServer = ApiServer.instance;
