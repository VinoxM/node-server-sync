/**
 * 对 Guard 列表按 order 数值升序排序（默认 0，同 order 保持稳定注册顺序）
 * @param {Array<any>} guardModules
 * @returns {Array<any>}
 */
export function sortGuardModules(guardModules) {
    return [...(guardModules || [])].sort((a, b) => (a?.order ?? 0) - (b?.order ?? 0));
}

/**
 * 对 Interceptor 列表按 order 数值升序排序（默认 0，同 order 保持稳定注册顺序）
 * @param {Array<any>} interceptors
 * @returns {Array<any>}
 */
export function sortInterceptorModules(interceptors) {
    return [...(interceptors || [])].sort((a, b) => (a?.order ?? 0) - (b?.order ?? 0));
}

function wrapEnabled(fn, enabled) {
    if (typeof enabled !== 'function') {
        return fn;
    }
    return async (req, res, route) => {
        if (!enabled()) {
            return;
        }
        await fn(req, res, route);
    };
}

function hasInterceptorHooks(node) {
    return Boolean(
        node && typeof node === 'object' && (
            typeof node.preHandle === 'function'
            || typeof node.postHandle === 'function'
            || typeof node.afterCompletion === 'function'
        )
    );
}

/**
 * 通用路由编译器（零宿主业务假设）：
 * 对称调用所有已排序 Guard 与 Interceptor 的 `compile(route)` 自动裁剪并生成最小只读执行计划 (CompiledRoute)
 * @param {string} uniqueKey
 * @param {Record<string, any> & { routePath: string }} config
 * @param {{ guards?: ReadonlyArray<any>, interceptors?: ReadonlyArray<any> }} [deps={}]
 * @returns {import('#types/lifecycleTypes.d.ts').CompiledRoute}
 */
export function compileRoute(uniqueKey, config, { guards = [], interceptors = [] } = {}) {
    const method = ('' + (config?.method || 'all')).toLocaleLowerCase();
    const descriptor = Object.freeze({
        uniqueKey,
        method,
        routePath: config.routePath,
        config
    });

    const compiledGuards = [];
    for (const guardModule of guards) {
        if (!guardModule || typeof guardModule !== 'object') continue;
        let guardFn = null;
        if (typeof guardModule.compile === 'function') {
            guardFn = guardModule.compile(descriptor);
        } else if (typeof guardModule.check === 'function') {
            guardFn = guardModule.check;
        }
        if (typeof guardFn === 'function') {
            compiledGuards.push(wrapEnabled(guardFn, guardModule.enabled));
        }
    }

    const compiledInterceptors = [];
    for (const interceptorModule of interceptors) {
        if (!interceptorModule || typeof interceptorModule !== 'object') continue;
        let compiled = null;
        if (typeof interceptorModule.compile === 'function') {
            const produced = interceptorModule.compile(descriptor);
            if (hasInterceptorHooks(produced)) {
                compiled = Object.freeze({
                    name: produced.name ?? interceptorModule.name,
                    enabled: produced.enabled ?? interceptorModule.enabled,
                    match: produced.match ?? interceptorModule.match,
                    preHandle: produced.preHandle,
                    postHandle: produced.postHandle,
                    afterCompletion: produced.afterCompletion
                });
            }
        } else if (hasInterceptorHooks(interceptorModule)) {
            compiled = Object.freeze({
                name: interceptorModule.name,
                enabled: interceptorModule.enabled,
                match: interceptorModule.match,
                preHandle: interceptorModule.preHandle,
                postHandle: interceptorModule.postHandle,
                afterCompletion: interceptorModule.afterCompletion
            });
        }
        if (compiled) {
            compiledInterceptors.push(compiled);
        }
    }

    return Object.freeze({
        uniqueKey,
        method,
        routePath: config.routePath,
        config,
        guards: Object.freeze(compiledGuards),
        interceptors: Object.freeze(compiledInterceptors),
        needsBodyDecoding: method === 'post' || method === 'put' || method === 'all'
    });
}
