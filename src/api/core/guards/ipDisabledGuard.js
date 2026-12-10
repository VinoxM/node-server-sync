import { ipBlocker } from '#core/instance/ipBlocker.js';
import { getRequestRealIp } from '#utils/requestUtil.js';
import { GetterContextSubscribe } from '#core/context/subscribe.js';

/** 订阅 IP 封禁器忽略检查的 API 路径正则列表 */
const ipBlockIgnoreRegex = new GetterContextSubscribe(
    'ipBlockIgnore',
    () => __env.get('api.ipBlocker.blockIgnore', []).map((r) => new RegExp(r))
);

/**
 * Edge Guard: 恶意 IP 封禁准入守卫（由 api.ipBlocker.enable 自控启停）
 * @type {import('#types/lifecycleTypes.d.ts').ApiGuardFn}
 */
export function ipDisabledGuard(req) {
    if (!ipBlocker.ready()) {
        return;
    }
    const url = req.path;
    const realIp = getRequestRealIp(req);
    if (ipBlockIgnoreRegex.getValue().some((r) => r.test(url)) || ipBlocker.check(realIp)) {
        return;
    }
    req.destroy();
    throw { msg: 'Forbidden.', code: -403, status: 403 };
}
