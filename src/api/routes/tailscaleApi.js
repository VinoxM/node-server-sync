import { defineRoutes } from '#utils/defineUtil.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyNotBlank } from '#utils/preCheckUtil.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';
import {
    createDeviceKey,
    deleteDeviceKey,
    getTailscaleRuntimeStatus,
    listManagedDeviceKeys,
    rotateDeviceKey,
    syncAndRotateExpiringKeys,
    updateDeviceMeta
} from '#modules/tailscale/service/tailscaleKeyService.js';
import { scanManagedMachines } from '#modules/tailscale/service/tailscaleMachineService.js';

const { GET, POST } = apiMethodConst;

/** 获取 Tailscale 管理路由通信秘钥 */
const needSecret = () => 'mAou5820.tailscale';

/**
 * Tailscale 受管标签 Auth-Key 生命周期与机器只读巡检路由模块 (`/tailscale/*`)
 * 仅操作配置项 `tailscale.managedTag`（默认 `tag:mihomo-client`）范围内的资源；
 * 所有管理接口均不返回 auth-key 明文。
 */
export default defineRoutes({
    basePath: '/tailscale',
    defaults: {
        allowCIDR,
        needSecret
    },

    /**
     * 查询 Tailscale 模块运行态非敏感配置摘要（是否启用、OAuth 是否就绪、受管标签与默认策略/阈值）
     */
    '/status': {
        method: GET,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_READ),
        callback: () => getTailscaleRuntimeStatus()
    },

    /**
     * 查询 SQLite 中所有受管设备与 Auth-Key 元数据（不含明文密钥）
     */
    '/devices': {
        method: GET,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_READ),
        callback: () => listManagedDeviceKeys()
    },

    /**
     * 新增受管设备并向 Tailscale 签发受管标签 Auth-Key 加密落库
     * 请求体：{ device: string, hostname?: string, reusable?: boolean, ephemeral?: boolean, preauthorized?: boolean, expirySeconds?: number, remark?: string }
     */
    '/devices/create': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_WRITE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'device'),
        callback: (/** @type {ApiRequest} */ req) => createDeviceKey(req.body)
    },

    /**
     * 更新受管设备元信息与签发策略（支持 rotateNow=true 立即按新策略重签）
     * 请求体：{ device: string, hostname?: string | null, reusable?: boolean, ephemeral?: boolean, preauthorized?: boolean, expirySeconds?: number, enabled?: boolean, remark?: string | null, rotateNow?: boolean, revokeImmediately?: boolean }
     */
    '/devices/update': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_WRITE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'device'),
        callback: (/** @type {ApiRequest} */ req) => updateDeviceMeta(req.body)
    },

    /**
     * 手动为指定受管设备轮换新的 Auth-Key（默认保留旧 Key 宽限期，支持 revokeImmediately=true 立即吊销）
     * 请求体：{ device: string, revokeImmediately?: boolean }
     */
    '/devices/rotate': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_WRITE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'device'),
        callback: (/** @type {ApiRequest} */ req) => rotateDeviceKey(req.body.device, {
            revokeImmediately: Boolean(req.body?.revokeImmediately),
            reason: 'manual-api'
        })
    },

    /**
     * 删除受管设备记录，并默认吊销远端关联的受管 Auth-Key
     * 请求体：{ device: string, revokeRemote?: boolean }
     */
    '/devices/delete': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_WRITE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'device'),
        callback: (/** @type {ApiRequest} */ req) => deleteDeviceKey(req.body.device, {
            revokeRemote: req.body?.revokeRemote
        })
    },

    /**
     * 手动触发一次 Auth-Key 对账、到期旧 Key 吊销与临期自动轮换
     */
    '/keys/sync': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_WRITE),
        callback: () => syncAndRotateExpiringKeys('Manual')
    },

    /**
     * 只读扫描受管标签下的机器在线状态与疑似僵尸机报告（不执行任何删除操作）
     */
    '/machines/scan': {
        method: GET,
        needAuth: authManage(PERMISSION.OPS_TAILSCALE_READ),
        callback: () => scanManagedMachines({ strict: true, notify: false, trigger: 'Manual' })
    }
});
