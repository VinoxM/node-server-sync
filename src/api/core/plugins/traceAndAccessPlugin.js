import { definePlugin } from '#http';
import { Tracer } from '#core/infra/tracer.js';
import { getRequestRealIp, maskSensitiveUrl } from '#utils/requestUtil.js';

function formatMethod(method) {
    return ('' + method).toLocaleUpperCase().padEnd(4, ' ');
}

function generateRequestTracePrefix(method, url) {
    const urlUnique = (url + '').split('/').filter(__isNotBlank).map((s) => s.substring(0, 1)).join('');
    return `REQ_${method.substring(0, 1)}_${urlUnique}`.toLocaleUpperCase();
}

/**
 * node-server 链路追踪与访问日志插件：
 * 在最外层包裹 `Tracer.run`（AsyncLocalStorage 全链路上下文 + 流式 response 绑定）并打印访问日志
 */
export function createTraceAndAccessPlugin() {
    return definePlugin((kernel) => {
        const logger = kernel.getLogger();
        kernel.wrapRequest((req, res, route, next) => {
            const config = route?.config;
            const run = () => {
                if (!config?.ignoreAccessPrint) {
                    logger?.info?.(`[Request Access] [${formatMethod(req.method)}] ${maskSensitiveUrl(req.url)} From ${getRequestRealIp(req)}`);
                }
                return next();
            };

            if (config?.ignoreTrace) {
                return run();
            }

            const tracePrefix = generateRequestTracePrefix(route.method, req.url || route.routePath);
            const traceId = Tracer.generateTraceId(tracePrefix);
            const store = config?.maybeStream ? { traceId, response: res } : { traceId };
            return Tracer.run(store, run);
        });
    });
}
