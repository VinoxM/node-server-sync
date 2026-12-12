import { defineGuard } from '#http';
import { policyAllowsPat } from '#modules/account/utils/authPolicyUtil.js';
import { extractPatBearerToken } from '../authEngine.js';
import { apiDisabledGuard } from './apiDisabledGuard.js';
import { allowHostsGuard } from './allowHostsGuard.js';
import { ipDisabledGuard } from './ipDisabledGuard.js';
import { tokenBucketGuard } from './tokenBucketGuard.js';
import { needSecretGuard } from './needSecretGuard.js';

/**
 * node-server 宿主准入守卫执行顺序基准常量（数值越小越先执行）
 * 边缘防护 (-1000 ~ -600) -> 认证鉴权 (-500) -> 业务扩展守卫 (0+)
 * @readonly
 */
export const GUARD_ORDER = Object.freeze({
    API_DISABLED: -1000,
    ALLOW_HOSTS: -900,
    IP_DISABLED: -800,
    TOKEN_BUCKET: -700,
    NEED_SECRET: -600,
    AUTH: -500,
    BUSINESS: 0
});

/**
 * node-server 内建边缘准入守卫标准模块集合（按 GUARD_ORDER 排序，支持启动期 compile() 自裁剪）
 */
export const NODE_SERVER_EDGE_GUARD_MODULES = Object.freeze([
    defineGuard({
        name: 'apiDisabled',
        order: GUARD_ORDER.API_DISABLED,
        check: apiDisabledGuard
    }),
    defineGuard({
        name: 'allowHosts',
        order: GUARD_ORDER.ALLOW_HOSTS,
        check: allowHostsGuard
    }),
    defineGuard({
        name: 'ipDisabled',
        order: GUARD_ORDER.IP_DISABLED,
        check: ipDisabledGuard
    }),
    defineGuard({
        name: 'tokenBucket',
        order: GUARD_ORDER.TOKEN_BUCKET,
        check: tokenBucketGuard
    }),
    defineGuard({
        name: 'needSecret',
        order: GUARD_ORDER.NEED_SECRET,
        compile: ({ config }) => {
            // ignoreSecret === true 的路由在启动期直接自裁剪跳过本守卫
            if (config?.ignoreSecret === true) {
                return null;
            }
            // 显式包含 authPat 分支的路由，当请求携带 `Authorization: Bearer mbt_...` 时豁免前端静态 secret，
            // 紧随其后的 rbacAuth (-500) 会立即执行密码学 PAT 核验并阻断伪造令牌
            if (policyAllowsPat(config?.needAuth)) {
                return (req, res, route) => {
                    if (extractPatBearerToken(req)) {
                        return;
                    }
                    return needSecretGuard(req, res, route);
                };
            }
            return needSecretGuard;
        }
    })
]);

/** 兼容导出函数数组 */
export const CORE_EDGE_GUARDS = Object.freeze([
    apiDisabledGuard,
    allowHostsGuard,
    ipDisabledGuard,
    tokenBucketGuard
]);

export {
    apiDisabledGuard,
    allowHostsGuard,
    ipDisabledGuard,
    tokenBucketGuard,
    needSecretGuard
};
