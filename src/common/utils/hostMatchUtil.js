import ipaddr from 'ipaddr.js';
import pm from 'picomatch';
import { getRequestHost, getRequestRealIp } from '#utils/requestUtil.js';

/**
 * 校验指定 IP 是否属于目标 CIDR 子网或精确匹配单个 IP（兼容 '192.168.31.0/24' 与 '127.0.0.1'）
 * @param {string} inputIp - 待检测的 IP 地址
 * @param {string} cidrOrIp - CIDR 子网字符串或单个 IP 地址
 * @returns {boolean} 是否匹配
 */
export function checkSubnet(inputIp, cidrOrIp) {
    if (!inputIp || !cidrOrIp || typeof inputIp !== 'string' || typeof cidrOrIp !== 'string') {
        return false;
    }
    const cleanInput = inputIp.trim();
    const cleanRule = cidrOrIp.trim();
    if (!cleanInput || !cleanRule) {
        return false;
    }
    try {
        const addr = ipaddr.parse(cleanInput);
        if (cleanRule.includes('/')) {
            const [range, bits] = ipaddr.parseCIDR(cleanRule);
            if (addr.kind() === range.kind()) {
                return addr.match(range, bits);
            }
            return false;
        }
        const target = ipaddr.parse(cleanRule);
        return addr.kind() === target.kind() && addr.toNormalizedString() === target.toNormalizedString();
    } catch (ex) {
        __log?.error?.('[Allow Hosts] Check subnet failed.', ex?.message || ex);
    }
    return false;
}

/**
 * 校验请求 Host 是否命中白名单（支持 picomatch 通配符）
 * @param {string} host - 请求 Host 主机名
 * @param {string[]} [allowHosts=[]] - 允许的 Host 规则列表（为空表示不限制）
 * @returns {boolean}
 */
export function matchesAllowHosts(host, allowHosts = []) {
    if (!Array.isArray(allowHosts) || allowHosts.length === 0) {
        return true;
    }
    const hostMatcher = pm(allowHosts);
    return hostMatcher(host || '');
}

/**
 * 校验来源 IP 是否命中 CIDR/IP 白名单
 * @param {string} realIp - 客户端真实 IP
 * @param {string[]} [allowCIDR=[]] - 允许的 CIDR/IP 列表（为空表示不限制）
 * @returns {boolean}
 */
export function matchesAllowCIDR(realIp, allowCIDR = []) {
    if (!Array.isArray(allowCIDR) || allowCIDR.length === 0) {
        return true;
    }
    return allowCIDR.some((cidr) => checkSubnet(realIp, cidr));
}

/**
 * 综合校验请求是否满足给定的 Host 与 CIDR 白名单约束
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req
 * @param {{ allowHosts?: string[], allowCIDR?: string[] }} [rules={}]
 * @returns {{ allowed: boolean, reason?: 'host' | 'cidr' }}
 */
export function checkRequestAccessRules(req, { allowHosts = [], allowCIDR = [] } = {}) {
    if (Array.isArray(allowHosts) && allowHosts.length > 0) {
        const host = getRequestHost(req);
        if (!matchesAllowHosts(host, allowHosts)) {
            return { allowed: false, reason: 'host' };
        }
    }
    if (Array.isArray(allowCIDR) && allowCIDR.length > 0) {
        const realIp = getRequestRealIp(req);
        if (!matchesAllowCIDR(realIp, allowCIDR)) {
            return { allowed: false, reason: 'cidr' };
        }
    }
    return { allowed: true };
}
