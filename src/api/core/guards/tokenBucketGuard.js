import { GetterContextSubscribe } from '#core/context/subscribe.js';
import { tokenBucket } from '#core/instance/tokenBucket.js';

/** 订阅需限流的 API 路径正则列表 */
const needTokenApiSubscribe = new GetterContextSubscribe(
    'NeedTokenApi',
    () => __env.get('api.tokenBucket.needToken', []).map((r) => new RegExp(r))
);

/**
 * Edge Guard: 令牌桶限流准入守卫（由 api.tokenBucket.config.enable 自控启停）
 * @type {import('#types/lifecycleTypes.d.ts').ApiGuardFn}
 */
export function tokenBucketGuard(req) {
    if (!tokenBucket.ready()) {
        return;
    }
    const url = req.path;
    if (!needTokenApiSubscribe.getValue().some((r) => r.test(url)) || tokenBucket.getToken()) {
        return;
    }
    throw { msg: 'Too Many Requests.', code: -429, status: 429 };
}
