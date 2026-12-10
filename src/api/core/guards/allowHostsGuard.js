import { getRequestHost, getRequestRealIp } from '#utils/requestUtil.js';
import { matchesAllowCIDR, matchesAllowHosts } from '#utils/hostMatchUtil.js';

function urlMatch(url, reg) {
    try {
        return new RegExp(reg).test(url);
    } catch (ex) {
        __log.error('[Allow Hosts] UrlMatch failed.', ex?.message || ex);
    }
    return false;
}

function getAllowHosts(url = '', config, allowHostsOptions = []) {
    const allowHosts = Array.from(config?.allowHosts ?? []);
    const allowCIDR = Array.from(config?.allowCIDR ?? []);
    for (const opt of allowHostsOptions) {
        if (opt?.api && urlMatch(url, opt?.api)) {
            allowHosts.push(...(opt?.hosts || []));
            allowCIDR.push(...(opt?.cidr || []));
        }
    }
    return { allowHosts, allowCIDR };
}

/**
 * Edge Guard: 访问来源白名单（Host / CIDR）准入守卫
 * @type {import('#types/lifecycleTypes.d.ts').ApiGuardFn}
 */
export function allowHostsGuard(req, _res, route) {
    const realIp = getRequestRealIp(req);
    const host = getRequestHost(req);
    const url = req.path;
    const allowHostsOptions = __env.get('api.allowHosts', []);
    const { allowHosts, allowCIDR } = getAllowHosts(url, route?.config, allowHostsOptions);
    if (allowHosts.length > 0 && !matchesAllowHosts(host, allowHosts)) {
        throw { msg: 'Host Not Allowed.', code: -403, status: 403 };
    }
    if (allowCIDR.length > 0 && !matchesAllowCIDR(realIp, allowCIDR)) {
        throw { msg: 'Not Allowed.', code: -403, status: 403 };
    }
}
