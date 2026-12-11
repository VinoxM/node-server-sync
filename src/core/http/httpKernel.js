import express from 'express';
import cors from 'cors';
import http from 'http';
import { createDefaultMessageConverterRegistry } from './messageConverters.js';
import { defaultExceptionResolver, defaultResponseEncoder } from './defaultCodecs.js';
import { compileRoute, sortGuardModules, sortInterceptorModules } from './routeCompiler.js';
import { resolveRouteConfig } from './defineHelpers.js';

const SUPPORTED_HTTP_METHODS = ['get', 'post', 'put', 'delete', 'all'];

function formatMethod(method) {
    return ('' + method).toLocaleUpperCase().padEnd(4, ' ');
}

/**
 * 纯净可跨服务复用的 HTTP 微内核 (零宿主业务耦合、零全局隐式依赖)
 *
 * 显式 4 阶段请求执行模型：
 * - Stage 1: Guards（按 order 升序排序并在启动期经 compile(route) 自裁剪，零 Body 读取）
 * - Stage 2: MessageConverter（可扩展入站 MIME 解码，仅 POST / PUT / ALL 按需执行）
 * - Stage 3: HandlerInterceptor.preHandle（按 order 升序并在启动期经 compile(route) 自裁剪）
 * - Stage 4: Handler -> 逆序 postHandle -> ResponseEncoder / ExceptionResolver -> finally 逆序 afterCompletion
 */
export class HttpKernel {
    /** @type {boolean} */
    #ready = false;

    /** @type {boolean} */
    #draining = false;

    /** @type {express.Express | null} */
    #app = null;

    /** @type {http.Server | null} */
    #httpServer = null;

    /** @type {{ port: number, cors: boolean | object }} */
    #serverConf = {
        port: 8082,
        cors: false
    };

    /** @type {import('#types/lifecycleTypes.d.ts').HttpKernelLogger} */
    #logger = console;

    /** @type {Record<string, Record<string, any> & { routePath: string }>} */
    #routeMappings = {};

    /** @type {Record<string, import('#types/lifecycleTypes.d.ts').CompiledRoute>} */
    #compiledRoutes = {};

    /** @type {import('./messageConverters.js').MessageConverterRegistry} */
    #messageConverters;

    /** @type {import('#types/lifecycleTypes.d.ts').ResponseEncoder} */
    #responseEncoder = defaultResponseEncoder;

    /** @type {import('#types/lifecycleTypes.d.ts').ExceptionResolver} */
    #exceptionResolver = defaultExceptionResolver;

    /** @type {Array<import('#types/lifecycleTypes.d.ts').ApiGuardModule>} */
    #guards = [];

    /** @type {Array<import('#types/lifecycleTypes.d.ts').ApiHandlerInterceptor>} */
    #interceptors = [];

    /** @type {Array<import('#types/lifecycleTypes.d.ts').RequestContextWrapper>} */
    #requestWrappers = [];

    /** @type {Array<(httpServer: http.Server) => void>} */
    #httpServerHooks = [];

    /** @type {Array<() => void | Promise<void>>} */
    #drainingHooks = [];

    /**
     * @param {{
     *   port?: number,
     *   cors?: boolean | object,
     *   logger?: import('#types/lifecycleTypes.d.ts').HttpKernelLogger,
     *   defaultBodyLimit?: number | (() => number),
     *   messageConverters?: import('./messageConverters.js').MessageConverterRegistry,
     *   responseEncoder?: import('#types/lifecycleTypes.d.ts').ResponseEncoder,
     *   exceptionResolver?: import('#types/lifecycleTypes.d.ts').ExceptionResolver
     * }} [options={}]
     */
    constructor(options = {}) {
        this.#messageConverters = options.messageConverters
            || createDefaultMessageConverterRegistry({ defaultBodyLimit: options.defaultBodyLimit });
        this.configure(options);
    }

    /**
     * 启动前更新内核基础配置（可多次调用，启动后忽略）
     * @param {{
     *   port?: number,
     *   cors?: boolean | object,
     *   logger?: import('#types/lifecycleTypes.d.ts').HttpKernelLogger,
     *   defaultBodyLimit?: number | (() => number),
     *   messageConverters?: import('./messageConverters.js').MessageConverterRegistry,
     *   responseEncoder?: import('#types/lifecycleTypes.d.ts').ResponseEncoder,
     *   exceptionResolver?: import('#types/lifecycleTypes.d.ts').ExceptionResolver
     * }} [options={}]
     * @returns {this}
     */
    configure(options = {}) {
        if (this.#app || this.#ready || !options) return this;
        if (options.port !== undefined) {
            this.#serverConf.port = options.port;
        }
        if (options.cors !== undefined) {
            this.#serverConf.cors = options.cors;
        }
        if (options.logger) {
            this.#logger = options.logger;
        }
        if (options.messageConverters) {
            this.#messageConverters = options.messageConverters;
        }
        if (options.defaultBodyLimit !== undefined) {
            this.#messageConverters.setDefaultBodyLimit(options.defaultBodyLimit);
        }
        if (options.responseEncoder) {
            this.#responseEncoder = options.responseEncoder;
        }
        if (options.exceptionResolver) {
            this.#exceptionResolver = options.exceptionResolver;
        }
        return this;
    }

    /**
     * 挂载标准插件函数
     * @param {import('#types/lifecycleTypes.d.ts').HttpKernelPlugin} plugin
     * @returns {this}
     */
    use(plugin) {
        if (this.#app || typeof plugin !== 'function') return this;
        plugin(this);
        return this;
    }

    /**
     * 替换出站响应编码器
     * @param {import('#types/lifecycleTypes.d.ts').ResponseEncoder} encoder
     * @returns {this}
     */
    setResponseEncoder(encoder) {
        if (this.#app || !encoder || typeof encoder.encode !== 'function') return this;
        this.#responseEncoder = encoder;
        return this;
    }

    /**
     * 替换全局异常解析器
     * @param {import('#types/lifecycleTypes.d.ts').ExceptionResolver} resolver
     * @returns {this}
     */
    setExceptionResolver(resolver) {
        if (this.#app || !resolver || typeof resolver.resolve !== 'function') return this;
        this.#exceptionResolver = resolver;
        return this;
    }

    /**
     * 注册最外层请求上下文包装器（如 Tracer / AsyncLocalStorage / 访问日志）
     * @param {import('#types/lifecycleTypes.d.ts').RequestContextWrapper} wrapper
     * @returns {this}
     */
    wrapRequest(wrapper) {
        if (this.#app || typeof wrapper !== 'function') return this;
        this.#requestWrappers.push(wrapper);
        return this;
    }

    /**
     * 注册底层原生 http.Server 创建后的挂载钩子（如独立 WebSocket Upgrade 适配器）
     * @param {(httpServer: http.Server) => void} hook
     * @returns {this}
     */
    onHttpServerCreated(hook) {
        if (this.#httpServer) {
            if (typeof hook === 'function') hook(this.#httpServer);
            return this;
        }
        if (typeof hook === 'function') {
            this.#httpServerHooks.push(hook);
        }
        return this;
    }

    /**
     * 注册停机排水钩子（在 stop() 进入 draining 状态后立即触发，供 WS / SSE 等长连接插件优雅关闭连接）
     * @param {() => void | Promise<void>} hook
     * @returns {this}
     */
    onDraining(hook) {
        if (typeof hook === 'function') {
            this.#drainingHooks.push(hook);
        }
        return this;
    }

    /**
     * 注册自定义协议消息转换器
     * @param {string} mimeType
     * @param {Function} converter
     * @returns {this}
     */
    registerMessageConverter(mimeType, converter) {
        if (this.#app) return this;
        this.#messageConverters.register(mimeType, converter);
        return this;
    }

    /**
     * 注册单个准入守卫（支持按 order 升序排序与启动期 compile() 自裁剪）
     * @param {import('#types/lifecycleTypes.d.ts').ApiGuardModule} guard
     * @returns {this}
     */
    addGuard(guard) {
        if (this.#app || !guard || typeof guard !== 'object') return this;
        if (typeof guard.compile !== 'function' && typeof guard.check !== 'function') return this;
        this.#guards.push(guard);
        return this;
    }

    /**
     * 批量注册准入守卫列表
     * @param {Array<import('#types/lifecycleTypes.d.ts').ApiGuardModule>} guards
     * @returns {this}
     */
    addGuards(guards) {
        if (this.#app || !Array.isArray(guards) || guards.length === 0) return this;
        for (const guard of guards) {
            this.addGuard(guard);
        }
        return this;
    }

    /**
     * 注册单个处理器环绕拦截器
     * @param {import('#types/lifecycleTypes.d.ts').ApiHandlerInterceptor} interceptor
     * @returns {this}
     */
    addInterceptor(interceptor) {
        if (this.#app || !interceptor || typeof interceptor !== 'object') return this;
        const hasAnyHook = typeof interceptor.compile === 'function'
            || typeof interceptor.preHandle === 'function'
            || typeof interceptor.postHandle === 'function'
            || typeof interceptor.afterCompletion === 'function';
        if (!hasAnyHook) return this;
        this.#interceptors.push(interceptor);
        return this;
    }

    /**
     * 批量注册处理器环绕拦截器列表
     * @param {Array<import('#types/lifecycleTypes.d.ts').ApiHandlerInterceptor>} interceptors
     * @returns {this}
     */
    addInterceptors(interceptors) {
        if (this.#app || !Array.isArray(interceptors) || interceptors.length === 0) return this;
        for (const interceptor of interceptors) {
            this.addInterceptor(interceptor);
        }
        return this;
    }

    /**
     * 注册路由映射模块（支持 basePath 与 defaults 浅合并继承）
     * @param {import('#types/routeTypes.d.ts').ApiRouteModule} mapping
     * @returns {this}
     */
    addRoutes(mapping) {
        if (this.#app || !mapping || typeof mapping !== 'object') return this;
        for (const key of Object.keys(mapping)) {
            if (!key.startsWith('/')) continue;
            const resolvedConfig = resolveRouteConfig(mapping, key);
            if (!resolvedConfig) continue;
            const method = ('' + (resolvedConfig.method || 'all')).toLocaleLowerCase();
            const uniqueKey = `${method}:${resolvedConfig.routePath}`;
            this.#routeMappings[uniqueKey] = resolvedConfig;
        }
        return this;
    }

    getLogger() {
        return this.#logger;
    }

    getMessageConverters() {
        return this.#messageConverters;
    }

    getHttpServer() {
        return this.#httpServer;
    }

    getListeningAddress() {
        return this.#httpServer?.address?.() ?? null;
    }

    getRouteMappings() {
        return Object.freeze(
            Object.entries(this.#routeMappings).map(([uniqueKey, config]) => Object.freeze({
                uniqueKey,
                method: ('' + (config?.method || 'all')).toLocaleLowerCase(),
                routePath: config.routePath,
                config
            }))
        );
    }

    getCompiledRoutes() {
        return Object.freeze(Object.values(this.#compiledRoutes));
    }

    ready() {
        return this.#ready;
    }

    draining() {
        return this.#draining;
    }

    async #executeRoute(req, res, route) {
        const { config } = route;
        const responseCtx = { req, res, route, logger: this.#logger };
        const enteredInterceptors = [];
        let caughtError = null;

        try {
            // Stage 1: Admission Guards（按 order 升序，零 Body 读取）
            for (const guard of route.guards) {
                await guard(req, res, route);
            }

            // Stage 2: MessageConverter（仅 POST / PUT / ALL 按需解码）
            if (route.needsBodyDecoding) {
                await this.#messageConverters.decode(req, config);
            }

            // Stage 3: HandlerInterceptor.preHandle（启动期已按路由自裁剪）
            for (const interceptor of route.interceptors) {
                if (typeof interceptor.enabled === 'function' && !interceptor.enabled()) continue;
                if (typeof interceptor.match === 'function' && !interceptor.match(route, req)) continue;
                if (typeof interceptor.preHandle === 'function') {
                    await interceptor.preHandle(req, res, route);
                }
                enteredInterceptors.push(interceptor);
            }

            // Stage 4: Route Handler + 逆序 postHandle + ResponseEncoder
            let result = await config.callback(req, res);
            for (let i = enteredInterceptors.length - 1; i >= 0; i--) {
                const postHandle = enteredInterceptors[i].postHandle;
                if (typeof postHandle === 'function') {
                    const nextResult = await postHandle(req, res, route, result);
                    if (nextResult !== undefined) {
                        result = nextResult;
                    }
                }
            }
            await this.#responseEncoder.encode(result, responseCtx);
        } catch (err) {
            caughtError = err;
            await this.#exceptionResolver.resolve(err, responseCtx);
        } finally {
            // Stage 5: 逆序 afterCompletion（异常隔离，不覆盖主错误）
            for (let i = enteredInterceptors.length - 1; i >= 0; i--) {
                const afterCompletion = enteredInterceptors[i].afterCompletion;
                if (typeof afterCompletion === 'function') {
                    try {
                        await afterCompletion(req, res, route, caughtError);
                    } catch (hookErr) {
                        this.#logger?.error?.('[HttpKernel] Interceptor afterCompletion failed:', hookErr);
                    }
                }
            }
        }
    }

    #runWrappedRoute(req, res, route) {
        const invoke = (idx) => {
            if (idx >= this.#requestWrappers.length) {
                return this.#executeRoute(req, res, route);
            }
            const wrapper = this.#requestWrappers[idx];
            return Promise.resolve(wrapper(req, res, route, () => invoke(idx + 1)));
        };
        return invoke(0).catch((err) => {
            return this.#exceptionResolver.resolve(err, { req, res, route, logger: this.#logger });
        });
    }

    #initExpressApp() {
        const app = express();
        if (this.#serverConf.cors) {
            app.use(typeof this.#serverConf.cors === 'object' ? cors(this.#serverConf.cors) : cors());
        }

        // 停机排水期间直接拒绝新请求
        app.use((req, res, next) => {
            if (!this.#draining) return next();
            void Promise.resolve(this.#exceptionResolver.resolve(
                { code: -503, status: 503, msg: 'Server is shutting down.' },
                { req, res, logger: this.#logger }
            ));
        });

        const sortedGuards = sortGuardModules(this.#guards);
        const sortedInterceptors = sortInterceptorModules(this.#interceptors);

        for (const uniqueKey of Object.keys(this.#routeMappings)) {
            const config = this.#routeMappings[uniqueKey];
            const { method: m, disabled, pathRegex = false, routePath } = config;
            if (disabled) continue;

            const method = ('' + m).toLocaleLowerCase();
            if (!SUPPORTED_HTTP_METHODS.includes(method)) continue;

            const compiledRoute = compileRoute(uniqueKey, config, {
                guards: sortedGuards,
                interceptors: sortedInterceptors
            });
            this.#compiledRoutes[uniqueKey] = compiledRoute;

            const mappingKey = pathRegex ? new RegExp(routePath) : routePath;
            app[method](mappingKey, (req, res) => {
                void this.#runWrappedRoute(req, res, compiledRoute);
            });
            this.#logger?.info?.(`[Server] Request mapping registered: [${formatMethod(method)}] ${routePath}`);
        }

        app.use((req, res) => {
            void Promise.resolve(this.#exceptionResolver.resolve(
                { code: -404, status: 404, msg: 'Not Found.' },
                { req, res, logger: this.#logger }
            ));
        });
        this.#logger?.info?.('[Server] Request mapping registered: [ALL ] * -> 404 Not Found.');
        this.#app = app;
    }

    /**
     * 启动 HTTP 微内核（构建 Express 应用 -> 创建原生 http.Server -> 执行 onHttpServerCreated 钩子 -> 监听端口）
     * @returns {Promise<http.Server>}
     */
    async start() {
        if (this.#httpServer && this.#ready) {
            return this.#httpServer;
        }
        this.#initExpressApp();
        const server = http.createServer(this.#app);
        this.#httpServer = server;

        for (const hook of this.#httpServerHooks) {
            hook(server);
        }

        const port = this.#serverConf.port;
        await new Promise((done) => {
            server.listen(port, () => {
                this.#ready = true;
                this.#logger?.info?.(`[Server] Started on port: ${port}.`);
                done();
            });
        });
        return server;
    }

    /**
     * 停机排水：拒绝新请求，并在宽限期内等待存量连接优雅关闭
     * @param {{ graceMs?: number }} [options={}]
     * @returns {Promise<void>}
     */
    async stop(options = {}) {
        const { graceMs = 3000 } = options;
        if (this.#draining) return;
        this.#draining = true;
        this.#ready = false;
        for (const hook of this.#drainingHooks) {
            try {
                await Promise.resolve(hook());
            } catch (err) {
                this.#logger?.error?.('[Server] Draining hook error:', err?.message || err);
            }
        }
        const server = this.#httpServer;
        if (!server) {
            this.#logger?.warn?.('[Server] No listening instance, skip HTTP drain.');
            return;
        }
        this.#logger?.info?.(`[Server] Draining: stop accepting new requests (grace ${graceMs}ms).`);
        await new Promise((done) => {
            let settled = false;
            let timer = null;
            const finish = () => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                done();
            };
            timer = setTimeout(() => {
                this.#logger?.warn?.('[Server] Drain grace period elapsed, force-closing remaining connections.');
                server.closeAllConnections?.();
                finish();
            }, graceMs);
            server.close(() => {
                this.#logger?.info?.('[Server] All HTTP connections closed.');
                finish();
            });
            server.closeIdleConnections?.();
        });
    }
}
