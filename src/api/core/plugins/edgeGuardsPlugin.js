import { DEFAULT_BODY_LIMIT, definePlugin } from '#http';
import { GetterContextSubscribe } from '#core/context/subscribe.js';
import { NODE_SERVER_EDGE_GUARD_MODULES } from '../guards/index.js';

/** 订阅全局请求体体积上限配置（支持热更新） */
const requestBodyLimit = new GetterContextSubscribe(
    'RequestBodyLimit',
    () => (typeof __env?.getEvaluate === 'function'
        ? __env.getEvaluate('api.requestBodyLimit', DEFAULT_BODY_LIMIT)
        : DEFAULT_BODY_LIMIT)
);

/**
 * node-server 边缘防护与热更新请求体上限插件：
 * 注册 apiDisabled / allowHosts / ipDisabled / tokenBucket / needSecret 守卫，并绑定动态请求体上限
 */
export function createEdgeGuardsPlugin() {
    return definePlugin((kernel) => {
        kernel.getMessageConverters().setDefaultBodyLimit(() => requestBodyLimit.getValue() ?? DEFAULT_BODY_LIMIT);
        kernel.addGuards(NODE_SERVER_EDGE_GUARD_MODULES);
    });
}
