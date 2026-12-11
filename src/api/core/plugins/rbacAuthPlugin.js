import { defineGuard, definePlugin } from '#http';
import { ANONYMOUS_ACTOR, defaultAuthEngine } from '../authEngine.js';
import { GUARD_ORDER } from '../guards/index.js';

/**
 * 将 node-server AuthEngine 封装为标准自裁剪 Guard 模块（order: GUARD_ORDER.AUTH）
 * 启动期通过 `compile(route)` 执行权限码合法性校验、Default Deny 审计与策略预编译
 * @param {import('../authEngine.js').AuthEngine} [authEngine=defaultAuthEngine]
 * @param {{ auditMode?: 'off' | 'warn' | 'strict' }} [options={}]
 * @returns {import('#types/lifecycleTypes.d.ts').ApiGuardModule}
 */
export function createRbacAuthGuard(authEngine = defaultAuthEngine, options = {}) {
    return defineGuard({
        name: 'rbacAuth',
        order: GUARD_ORDER.AUTH,
        compile: ({ uniqueKey, config }) => {
            const compiledAuth = authEngine.compileRouteAuth(uniqueKey, config, {
                auditMode: options.auditMode
            });
            // 纯公开路由（mode: 'public'）走零开销快路径，直接挂载不可变匿名主体，跳过请求上下文构造
            if (compiledAuth.kind === 'single' && compiledAuth.mode === 'public') {
                return (req) => {
                    req.actor = ANONYMOUS_ACTOR;
                };
            }
            return (req) => authEngine.authenticateAndAuthorize(req, compiledAuth, config, {
                protocol: 'http-download',
                routeKey: uniqueKey,
                routePath: config.routePath
            });
        }
    });
}

/**
 * 装配 node-server RBAC 鉴权引擎插件
 * @param {{
 *   authEngine?: import('../authEngine.js').AuthEngine,
 *   auditMode?: 'off' | 'warn' | 'strict'
 * }} [options={}]
 */
export function createRbacAuthPlugin(options = {}) {
    const authEngine = options.authEngine || defaultAuthEngine;
    return definePlugin((kernel) => {
        kernel.addGuard(createRbacAuthGuard(authEngine, { auditMode: options.auditMode }));
    });
}
