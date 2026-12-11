import { defaultAuthEngine } from '../authEngine.js';
import { createEdgeGuardsPlugin } from './edgeGuardsPlugin.js';
import { createEnvelopeCodecPlugin } from './envelopeCodecPlugin.js';
import { createRbacAuthPlugin } from './rbacAuthPlugin.js';
import { createRouteHooksPlugin } from './routeHooksPlugin.js';
import { createTraceAndAccessPlugin } from './traceAndAccessPlugin.js';
import { createWsUpgradePlugin } from './wsUpgradePlugin.js';

/**
 * 为指定 HttpKernel 实例一次性装配全部 node-server 宿主插件（单一真相源，保证 Fail-Closed）
 * @param {import('#http').HttpKernel} kernel
 * @param {{
 *   authEngine?: import('../authEngine.js').AuthEngine,
 *   authAuditMode?: 'off' | 'warn' | 'strict',
 *   wsChannels?: Array<{ channel: string, path: string, server: import('ws').WebSocketServer }>
 * }} [options={}]
 * @returns {import('#http').HttpKernel}
 */
export function installNodeServerPlugins(kernel, options = {}) {
    const authEngine = options.authEngine || defaultAuthEngine;
    kernel
        .use(createTraceAndAccessPlugin())
        .use(createEnvelopeCodecPlugin())
        .use(createEdgeGuardsPlugin())
        .use(createRbacAuthPlugin({
            authEngine,
            auditMode: options.authAuditMode
        }))
        .use(createRouteHooksPlugin());

    if (Array.isArray(options.wsChannels) && options.wsChannels.length > 0) {
        kernel.use(createWsUpgradePlugin(options.wsChannels, { authEngine }));
    }

    return kernel;
}

export {
    createEdgeGuardsPlugin,
    createEnvelopeCodecPlugin,
    createRbacAuthPlugin,
    createRouteHooksPlugin,
    createTraceAndAccessPlugin,
    createWsUpgradePlugin
};
