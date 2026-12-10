import { GetterContextSubscribe } from '#core/context/subscribe.js';

/** 订阅动态禁用的 API 路径正则列表 */
const apiDisabledRegex = new GetterContextSubscribe(
    'apiDisabled',
    () => __env.get('api.apiDisabled', []).map((r) => new RegExp(r))
);

/**
 * Edge Guard: API 动态禁用拦截守卫（支持配置热更新）
 * @type {import('#types/lifecycleTypes.d.ts').ApiGuardFn}
 */
export function apiDisabledGuard(req) {
    const url = req.path;
    if (apiDisabledRegex.getValue().some((r) => r.test(url))) {
        throw { code: -404, status: 404 };
    }
}
