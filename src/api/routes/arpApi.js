import { defineRoutes } from '#utils/defineUtil.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyNotBlank } from '#utils/preCheckUtil.js';
import { getWakeableServers, reloadServers, shutdownOnLan, wakeOnLan } from '#modules/arp/arpScanService.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';

const { POST, GET } = apiMethodConst;

/** 获取 ARP 主机管理模块通信秘钥 */
const needSecret = () => 'mAou5820.arp';

/**
 * 局域网 ARP 设备状态监控与电源管理路由模块 (`/arp/*`)
 */
export default defineRoutes({
    basePath: '/arp',
    defaults: {
        allowCIDR,
        needSecret
    },

    /**
     * 获取可唤醒的主机服务器列表及状态
     */
    '/getWakeableServers': {
        method: GET,
        needAuth: authManage(PERMISSION.ARP_READ),
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        callback: () => getWakeableServers()
    },

    /**
     * 热重载 ARP 服务的目标服务器配置 (targets.yaml)
     */
    '/reloadServers': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_SYSTEM_WRITE),
        callback: () => reloadServers()
    },

    /**
     * 唤醒主机服务器
     * 请求体参数：{ server: string }
     */
    '/wakeOnLan': {
        method: POST,
        needAuth: authManage(PERMISSION.ARP_WAKE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'server'),
        callback: (/** @type {ApiRequest} */ req) => wakeOnLan(req.body.server)
    },

    /**
     * 关闭主机服务器
     * 请求体参数：{ server: string }
     */
    '/shutdownOnLan': {
        method: POST,
        needAuth: authManage(PERMISSION.ARP_SHUTDOWN),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'server'),
        callback: (/** @type {ApiRequest} */ req) => shutdownOnLan(req.body.server)
    }
});
