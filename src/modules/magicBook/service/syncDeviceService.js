import {
    inferMagicBookClientId,
    listMagicBookDevices,
    removeDeviceByIdCompat,
    upsertDeviceBinding
} from '#modules/account/service/userDeviceService.js';

/**
 * 设备注册与会话更新服务（兼容代理层，底层统一落库 account.db -> user_devices）
 * @param {number} uid - 用户 ID
 * @param {{ device_id: string, device_name: string, platform: string }} param1
 * @param {string} [tokenHash] - 当前请求绑定的会话 Token Hash
 * @param {{ clientId?: string, loginIp?: string, userAgent?: string }} [meta={}]
 */
export const registerDevice = async (uid, { device_id, device_name, platform }, tokenHash, meta = {}) => {
    __isAnyBlank(device_id, device_name, platform) && __throwMessage('Missing device parameters.', -1, 400);
    const clientId = meta?.clientId || inferMagicBookClientId(platform);
    return upsertDeviceBinding({
        uid,
        clientId,
        deviceId: device_id,
        deviceName: device_name,
        platform,
        tokenHash,
        loginIp: meta?.loginIp || null,
        userAgent: meta?.userAgent || null
    });
};

/**
 * 获取当前用户的所有 Magic Book 登记设备列表（自动脱敏 tokenHash，并标记当前会话设备）
 * @param {number} uid - 用户 ID
 * @param {string} [currentTokenHash] - 当前请求携带的会话 Token Hash
 */
export const getDeviceList = async (uid, currentTokenHash = '') => {
    return listMagicBookDevices(uid, currentTokenHash);
};

/**
 * 移除指定设备授权并级联销毁对应 Token
 * @param {number} uid - 用户 ID
 * @param {string} deviceId - 设备标识
 */
export const removeDevice = async (uid, deviceId) => {
    return removeDeviceByIdCompat(uid, deviceId);
};
