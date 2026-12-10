import { defineInterceptor, definePlugin } from '#http';

/**
 * node-server 路由内联前置钩子插件（`preCheck` -> `preHandle`）：
 * 通过 `Interceptor.compile(route)` 在启动期自裁剪——未声明 `preCheck` / `preHandle` 的路由自动跳过，零运行开销；
 * `order: -100` 保证始终先于常规业务拦截器执行。
 */
export function createRouteHooksPlugin() {
    return definePlugin((kernel) => {
        kernel.addInterceptor(defineInterceptor({
            name: 'routePreHooks',
            order: -100,
            compile: ({ config }) => {
                const hasPreCheck = typeof config?.preCheck === 'function';
                const hasPreHandle = typeof config?.preHandle === 'function';
                if (!hasPreCheck && !hasPreHandle) {
                    return null;
                }
                return {
                    preHandle: async (req) => {
                        if (hasPreCheck) {
                            await config.preCheck(req);
                        }
                        if (hasPreHandle) {
                            await config.preHandle(req);
                        }
                    }
                };
            }
        }));
    });
}
