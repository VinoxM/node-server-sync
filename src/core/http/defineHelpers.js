/**
 * 路由定义辅助函数（零依赖纯函数，提供类型推导与 IDE 智能提示）
 * @param {import('#types/routeTypes.d.ts').ApiRouteModule} routes
 * @returns {import('#types/routeTypes.d.ts').ApiRouteModule}
 */
export function defineRoutes(routes) {
    return routes;
}

/**
 * 将单条路由配置与所属模块的 basePath / defaults 浅合并，返回与 HttpKernel.addRoutes 一致的完整路由配置。
 * 供 HttpKernel 内部注册与外部单元测试共用，保证合并规则单一来源。
 * @param {import('#types/routeTypes.d.ts').ApiRouteModule} routeModule
 * @param {`/${string}`} routeKey
 * @returns {(import('#types/routeTypes.d.ts').ApiRouteConfig & { routePath: string }) | null}
 */
export function resolveRouteConfig(routeModule, routeKey) {
    if (!routeModule || typeof routeModule !== 'object' || typeof routeKey !== 'string' || !routeKey.startsWith('/')) {
        return null;
    }
    const rawConfig = routeModule[routeKey];
    if (!rawConfig || typeof rawConfig !== 'object') {
        return null;
    }
    const basePath = routeModule.basePath ?? '';
    const defaults = (routeModule.defaults && typeof routeModule.defaults === 'object')
        ? routeModule.defaults
        : null;
    const mergedConfig = defaults ? { ...defaults, ...rawConfig } : { ...rawConfig };
    const routePath = mergedConfig.path ? (basePath + mergedConfig.path) : (basePath + routeKey);
    return { ...mergedConfig, routePath };
}

/**
 * 准入守卫定义辅助函数（支持启动期 compile() 自裁剪与运行期 enabled() 热开关）
 * @param {import('#types/lifecycleTypes.d.ts').ApiGuardModule} guard
 * @returns {import('#types/lifecycleTypes.d.ts').ApiGuardModule}
 */
export function defineGuard(guard) {
    return guard;
}

/**
 * 处理器环绕拦截器定义辅助函数
 * @param {import('#types/lifecycleTypes.d.ts').ApiHandlerInterceptor} interceptor
 * @returns {import('#types/lifecycleTypes.d.ts').ApiHandlerInterceptor}
 */
export function defineInterceptor(interceptor) {
    return interceptor;
}

/**
 * HttpKernel 插件定义辅助函数
 * @param {import('#types/lifecycleTypes.d.ts').HttpKernelPlugin} plugin
 * @returns {import('#types/lifecycleTypes.d.ts').HttpKernelPlugin}
 */
export function definePlugin(plugin) {
    return plugin;
}
