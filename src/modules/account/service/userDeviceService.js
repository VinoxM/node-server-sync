import { AUTH_CLIENT_META, MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import {
    deleteToken,
    listRawActiveSessions,
    revokeClientSessions,
    revokeOtherUserSessions,
    revokeUserSession
} from '#modules/authorization/authorizationService.js';
import { disconnectNotificationStreams } from '#modules/notification/service/notificationService.js';
import { isValidDeviceId } from '#utils/requestUtil.js';
import userDeviceRep from '../repository/userDeviceRep.js';

const MAX_DEVICE_NAME_LEN = 100;
const MAX_CUSTOM_NAME_LEN = 64;
const MAX_PLATFORM_LEN = 32;
const TOUCH_THROTTLE_MS = 60 * 1000;

/** 活跃时间节流表: `${uid}:${clientId || '*'}:${deviceId}` -> lastTouchedMs */
const lastTouchedMap = new Map();

/**
 * 依据 platform 推断默认的 Magic Book 客户端标识（兼容旧登记路径）
 * @param {string} [platform]
 * @returns {string}
 */
export function inferMagicBookClientId(platform) {
    const p = String(platform || '').trim().toLowerCase();
    if (p === 'android') return NEED_AUTH_CLIENT.MAGIC_BOOK_ANDROID;
    if (p.includes('pwa') || p === 'web') return NEED_AUTH_CLIENT.MAGIC_BOOK_PWA;
    if (p.includes('vscode')) return NEED_AUTH_CLIENT.MAGIC_BOOK_VSCODE;
    return NEED_AUTH_CLIENT.MAGIC_BOOK;
}

/**
 * 从 User-Agent 兜底推断可读设备名与平台
 * @param {string} [userAgent='']
 * @returns {{ deviceName: string, platform: string }}
 */
export function fallbackDeviceMetaFromUa(userAgent = '') {
    const s = String(userAgent || '');
    const os = /Windows/i.test(s)
        ? 'Windows'
        : /Macintosh|Mac OS X/i.test(s)
            ? 'macOS'
            : /Android/i.test(s)
                ? 'Android'
                : /iPhone|iPad|iOS/i.test(s)
                    ? 'iOS'
                    : /Linux/i.test(s)
                        ? 'Linux'
                        : '';
    const browser = /Edg\//i.test(s)
        ? 'Edge'
        : /Chrome\//i.test(s)
            ? 'Chrome'
            : /Firefox\//i.test(s)
                ? 'Firefox'
                : /Safari\//i.test(s)
                    ? 'Safari'
                    : /Electron/i.test(s)
                        ? 'Electron'
                        : '';

    const deviceName = browser && os
        ? `${browser} · ${os}`
        : (browser || os || 'Web Device');
    const platform = /Android/i.test(s)
        ? 'android-web'
        : /iPhone|iPad|iOS/i.test(s)
            ? 'ios-web'
            : 'web';

    return { deviceName, platform };
}

/**
 * 规范化设备名与平台
 */
function normalizeMeta({ deviceName, platform, userAgent }) {
    const fallback = fallbackDeviceMetaFromUa(userAgent);
    const cleanName = typeof deviceName === 'string' && deviceName.trim()
        ? deviceName.trim().slice(0, MAX_DEVICE_NAME_LEN)
        : fallback.deviceName;
    const cleanPlatform = typeof platform === 'string' && platform.trim()
        ? platform.trim().toLowerCase().slice(0, MAX_PLATFORM_LEN)
        : fallback.platform;
    return { deviceName: cleanName, platform: cleanPlatform };
}

/**
 * 登录或显式登记设备时统一 Upsert（自动清理同一设备先前绑定的旧 Token，防 LRU 误伤其他设备）
 * @param {{
 *   uid: number,
 *   clientId: string,
 *   deviceId: string,
 *   deviceName?: string,
 *   platform?: string,
 *   tokenHash?: string | null,
 *   loginIp?: string | null,
 *   userAgent?: string | null
 * }} params
 */
export async function upsertDeviceBinding({
    uid,
    clientId,
    deviceId,
    deviceName,
    platform,
    tokenHash = null,
    loginIp = null,
    userAgent = null
}) {
    const cleanDeviceId = String(deviceId || '').trim();
    const cleanClientId = String(clientId || '').trim();
    if (!uid || !cleanDeviceId || !cleanClientId) {
        __throwMessage('Missing device binding parameters.', -1, 400);
    }

    const existing = await userDeviceRep.selectByUidClientDevice(uid, cleanClientId, cleanDeviceId);
    if (tokenHash && existing?.tokenHash && existing.tokenHash !== tokenHash) {
        await deleteToken(existing.tokenHash).catch(() => {});
    }

    const meta = normalizeMeta({ deviceName, platform, userAgent });
    const cleanIp = typeof loginIp === 'string' && loginIp !== 'Unknown' && loginIp.trim()
        ? loginIp.trim().slice(0, 64)
        : null;
    const cleanUa = typeof userAgent === 'string' && userAgent.trim()
        ? userAgent.trim().slice(0, 200)
        : null;

    await userDeviceRep.upsertDevice({
        uid,
        clientId: cleanClientId,
        deviceId: cleanDeviceId,
        deviceName: meta.deviceName,
        platform: meta.platform,
        tokenHash,
        lastLoginIp: cleanIp,
        lastUserAgent: cleanUa
    });

    return { success: true };
}

/**
 * 在签发新登录 Token 前，清理同一 (uid, clientId, deviceId) 既有的旧 Token
 */
export async function revokePreviousDeviceToken(uid, clientId, deviceId) {
    if (!uid || !clientId || !deviceId) return;
    const existing = await userDeviceRep.selectByUidClientDevice(uid, clientId, deviceId);
    if (existing?.tokenHash) {
        await deleteToken(existing.tokenHash).catch(() => {});
    }
}

/**
 * 校验设备是否在白名单中（供 Magic Book 增量同步与导入路径调用）
 * @param {number} uid
 * @param {string} deviceId
 */
export async function assertDeviceAuthorized(uid, deviceId) {
    __isBlank(deviceId) && __throwMessage('Device id is required.', -1, 400);
    const res = await userDeviceRep.selectByUidAndDeviceId(uid, deviceId);
    const rows = res?.data || [];
    if (rows.length === 0) {
        __throwMessage('Device authorization has been revoked.', -401, 401);
    }
    return rows[0];
}

/**
 * 解析用于刷新设备活跃时间的设备标识
 * - 优先使用身份载荷（JWT）中的 deviceId；
 * - 当载荷缺失 deviceId（旧版 Token）时，回退请求头 `device-id`，并校验其必须命中该用户的已登记设备白名单。
 * @param {number} uid
 * @param {string | null | undefined} actorDeviceId
 * @param {string} [headerDeviceId='']
 * @returns {Promise<string>}
 */
export async function resolveTouchDeviceId(uid, actorDeviceId, headerDeviceId = '') {
    const preferred = typeof actorDeviceId === 'string' ? actorDeviceId.trim() : '';
    if (preferred) return preferred;
    const header = typeof headerDeviceId === 'string' ? headerDeviceId.trim() : '';
    if (!uid || !header || !isValidDeviceId(header)) return '';
    const res = await userDeviceRep.selectByUidAndDeviceId(uid, header);
    const rows = Array.isArray(res?.data) ? res.data : [];
    return rows.length > 0 ? (rows[0].deviceId || header) : '';
}

/**
 * 带内存节流的设备活跃时间刷新（避免高频同步或每次 API 请求放大 SQLite 写入）
 * 注意：节流表为进程内 Map（多实例下各实例独立刷新，结果等价；服务重启后自动重建）。
 */
export async function touchDeviceActiveTime(uid, deviceId, { clientId = null, loginIp = null, force = false } = {}) {
    if (!uid || !deviceId) return;
    const key = `${uid}:${clientId || '*'}:${deviceId}`;
    const now = Date.now();
    const last = lastTouchedMap.get(key) || 0;
    if (!force && now - last < TOUCH_THROTTLE_MS) {
        return;
    }
    lastTouchedMap.set(key, now);
    const cleanIp = typeof loginIp === 'string' && loginIp.trim() && loginIp.trim().toLowerCase() !== 'unknown'
        ? loginIp.trim().slice(0, 64)
        : null;
    await userDeviceRep.updateActiveTime(uid, deviceId, { clientId, loginIp: cleanIp }).catch((err) => {
        __log?.warn?.(`[UserDevice] Failed to touch active time for ${deviceId}:`, err?.message || err);
    });
}

/**
 * 列举当前用户全部已登记设备（原始记录，含 tokenHash 供内部融合会话匹配，对外前需脱敏）
 * @param {number} uid
 */
export async function listRawUserDevices(uid) {
    const res = await userDeviceRep.selectByUid(uid);
    return Array.isArray(res?.data) ? res.data : [];
}

/**
 * 列举当前用户的 Magic Book 同步设备（兼容 `/magic-book/device/list` 既有响应格式）
 * @param {number} uid
 * @param {string} [currentTokenHash='']
 */
export async function listMagicBookDevices(uid, currentTokenHash = '') {
    const all = await listRawUserDevices(uid);
    const mbSet = new Set(MAGIC_BOOK_ALL_CLIENTS);
    return all
        .filter((row) => mbSet.has(row.clientId))
        .map(({ tokenHash, customName, deviceName, ...rest }) => ({
            ...rest,
            deviceName: customName || deviceName,
            customName: customName || null,
            isCurrent: Boolean(currentTokenHash && tokenHash && tokenHash === currentTokenHash)
        }));
}

/**
 * 修改指定设备的用户自定义备注名（传空或 null 恢复默认自动识别名）
 */
export async function renameUserDevice(uid, { clientId, deviceId, customName }) {
    const cleanClientId = String(clientId || '').trim();
    const cleanDeviceId = String(deviceId || '').trim();
    if (!cleanClientId || !cleanDeviceId) {
        __throwMessage('clientId and deviceId are required.', -1, 400);
    }

    const rawCustom = customName === null || customName === undefined ? '' : String(customName).trim();
    if (rawCustom.length > MAX_CUSTOM_NAME_LEN) {
        __throwMessage(`customName exceeds ${MAX_CUSTOM_NAME_LEN} characters.`, -1, 400);
    }
    const nextCustom = rawCustom || null;

    const existing = await userDeviceRep.selectByUidClientDevice(uid, cleanClientId, cleanDeviceId);
    if (!existing) {
        __throwMessage('Device not found.', -1, 404);
    }

    await userDeviceRep.updateCustomName(uid, cleanClientId, cleanDeviceId, nextCustom);
    return {
        success: true,
        clientId: cleanClientId,
        deviceId: cleanDeviceId,
        customName: nextCustom,
        displayName: nextCustom || existing.deviceName
    };
}

/**
 * 彻底移除指定用户的单个设备记录并级联销毁绑定的活跃会话 Token
 */
export async function removeUserDevice(uid, { clientId, deviceId }) {
    const cleanClientId = String(clientId || '').trim();
    const cleanDeviceId = String(deviceId || '').trim();
    if (!cleanClientId || !cleanDeviceId) {
        __throwMessage('clientId and deviceId are required.', -1, 400);
    }

    const existing = await userDeviceRep.selectByUidClientDevice(uid, cleanClientId, cleanDeviceId);
    if (!existing) {
        __throwMessage('Device not found.', -1, 404);
    }

    if (__isNotBlank(existing.tokenHash)) {
        await deleteToken(existing.tokenHash).catch((err) => {
            __log?.warn?.(`[UserDevice] Failed to delete token for device ${cleanDeviceId}:`, err?.message || err);
        });
    }
    await userDeviceRep.deleteByUidClientDevice(uid, cleanClientId, cleanDeviceId);
    lastTouchedMap.delete(`${uid}:${cleanClientId}:${cleanDeviceId}`);
    disconnectNotificationStreams({ uid, clientId: cleanClientId, deviceId: cleanDeviceId });

    return {
        success: true,
        clientId: cleanClientId,
        deviceId: cleanDeviceId
    };
}

/**
 * 按 (uid, deviceId) 移除设备并级联销毁关联 Token（兼容 `/magic-book/device/remove`）
 */
export async function removeDeviceByIdCompat(uid, deviceId) {
    __isBlank(deviceId) && __throwMessage('Device id is required.', -1, 400);
    const res = await userDeviceRep.selectByUidAndDeviceId(uid, deviceId);
    const rows = Array.isArray(res?.data) ? res.data : [];
    for (const row of rows) {
        if (__isNotBlank(row.tokenHash)) {
            await deleteToken(row.tokenHash).catch((err) => {
                __log?.warn?.(`[UserDevice] Failed to delete token for device ${deviceId}:`, err?.message || err);
            });
        }
        lastTouchedMap.delete(`${uid}:${row.clientId}:${deviceId}`);
    }
    if (rows.length > 0) {
        await userDeviceRep.deleteByUidAndDeviceId(uid, deviceId);
    }
    disconnectNotificationStreams({ uid, deviceId });
    return { success: true };
}

/**
 * 会话下线时清理对应 token_hash 绑定（可选同步删除设备记录）
 */
export async function handleSessionRevoked(uid, tokenHash, { clientId = null, deviceId = null, removeDevice = false } = {}) {
    if (removeDevice && uid && clientId && deviceId) {
        await userDeviceRep.deleteByUidClientDevice(uid, clientId, deviceId);
        lastTouchedMap.delete(`${uid}:${clientId}:${deviceId}`);
        return true;
    }
    if (removeDevice && tokenHash) {
        const row = await userDeviceRep.selectByTokenHash(tokenHash);
        if (row && Number(row.uid) === Number(uid)) {
            await userDeviceRep.deleteByUidClientDevice(row.uid, row.clientId, row.deviceId);
            lastTouchedMap.delete(`${row.uid}:${row.clientId}:${row.deviceId}`);
            return true;
        }
    }
    if (tokenHash) {
        await userDeviceRep.clearTokenHashByHash(tokenHash).catch(() => {});
    }
    return false;
}

export async function clearAllDeviceTokensForUid(uid) {
    if (!uid) return;
    await userDeviceRep.clearTokenHashByUid(uid).catch(() => {});
}

export function resetTouchThrottleForTest() {
    lastTouchedMap.clear();
}

/**
 * 构建当前用户的「全端融合在线会话 + 离线已登记设备」视图（全量 camelCase）
 * 合并规则：
 * 1. 在线会话优先按 (clientId, deviceId) 匹配，其次按 tokenHash 匹配 user_devices，合并为单条在线记录；
 * 2. 未升级老客户端在线会话无 deviceId，正常展示为 isOnline=true, hasDeviceRecord=false；
 * 3. 未匹配到活跃会话的 user_devices 记录作为离线已登记设备展示（isOnline=false, sessionId=null）；
 * 4. 附带 clients 汇总数组供前端按客户端 Tab 直接渲染。
 * @param {number} uid
 * @param {string} [currentHash='']
 */
export async function listUnifiedUserSessions(uid, currentHash = '') {
    const [activeSessions, registeredDevices] = await Promise.all([
        listRawActiveSessions(uid, currentHash),
        listRawUserDevices(uid)
    ]);

    const deviceByClientAndId = new Map();
    const deviceByTokenHash = new Map();
    for (const dev of registeredDevices) {
        deviceByClientAndId.set(`${dev.clientId}:${dev.deviceId}`, dev);
        if (dev.tokenHash) {
            deviceByTokenHash.set(dev.tokenHash, dev);
        }
    }

    const matchedDeviceKeys = new Set();
    const merged = [];

    for (const s of activeSessions) {
        let dev = null;
        if (s.deviceId) {
            dev = deviceByClientAndId.get(`${s.clientId}:${s.deviceId}`) || null;
        }
        if (!dev && s.hash) {
            dev = deviceByTokenHash.get(s.hash) || null;
        }
        if (dev) {
            matchedDeviceKeys.add(`${dev.clientId}:${dev.deviceId}`);
        }

        const effectiveDeviceId = s.deviceId || dev?.deviceId || null;
        const deviceName = dev?.deviceName || null;
        const customName = dev?.customName || null;
        const fallbackUaMeta = fallbackDeviceMetaFromUa(s.userAgent || dev?.lastUserAgent || '');
        const displayName = customName || deviceName || fallbackUaMeta.deviceName;
        const recordId = effectiveDeviceId
            ? `${s.clientId}:${effectiveDeviceId}`
            : `session:${s.sessionId}`;

        merged.push({
            recordId,
            sessionId: s.sessionId,
            isOnline: true,
            isCurrent: Boolean(s.isCurrent),
            clientId: s.clientId,
            clientLabel: s.clientLabel,
            clientCategory: s.clientCategory,
            deviceId: effectiveDeviceId,
            deviceName,
            customName,
            displayName,
            platform: dev?.platform || fallbackUaMeta.platform,
            hasDeviceRecord: Boolean(dev),
            issuedAt: s.issuedAt,
            expiresAt: s.expiresAt,
            lastActiveAt: s.lastActiveAt || dev?.lastActiveTime || s.issuedAt,
            // 展示最近活跃 IP：优先设备表实时刷新的 last_login_ip，设备记录缺失时回退 JWT 登录时 IP
            loginIp: dev?.lastLoginIp || s.loginIp || null,
            // 保留登录时 IP 作为独立审计字段（JWT 签发后不可变）
            issuedIp: s.loginIp || null,
            userAgent: dev?.lastUserAgent || s.userAgent || null
        });
    }

    for (const dev of registeredDevices) {
        const key = `${dev.clientId}:${dev.deviceId}`;
        if (matchedDeviceKeys.has(key)) continue;

        const meta = AUTH_CLIENT_META[dev.clientId] || { label: dev.clientId, category: 'other' };
        merged.push({
            recordId: key,
            sessionId: null,
            isOnline: false,
            isCurrent: false,
            clientId: dev.clientId,
            clientLabel: meta.label,
            clientCategory: meta.category,
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            customName: dev.customName || null,
            displayName: dev.customName || dev.deviceName,
            platform: dev.platform || 'web',
            hasDeviceRecord: true,
            issuedAt: null,
            expiresAt: null,
            lastActiveAt: dev.lastActiveTime || dev.createTime || null,
            loginIp: dev.lastLoginIp || null,
            issuedIp: null,
            userAgent: dev.lastUserAgent || null
        });
    }

    merged.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return Date.parse(b.lastActiveAt || 0) - Date.parse(a.lastActiveAt || 0);
    });

    const clientMap = new Map();
    let onlineTotal = 0;
    let offlineTotal = 0;

    for (const item of merged) {
        if (item.isOnline) onlineTotal++;
        else offlineTotal++;

        if (!clientMap.has(item.clientId)) {
            clientMap.set(item.clientId, {
                clientId: item.clientId,
                clientLabel: item.clientLabel,
                clientCategory: item.clientCategory,
                onlineCount: 0,
                offlineCount: 0,
                hasCurrent: false
            });
        }
        const summary = clientMap.get(item.clientId);
        if (item.isOnline) summary.onlineCount++;
        else summary.offlineCount++;
        if (item.isCurrent) summary.hasCurrent = true;
    }

    const clients = Array.from(clientMap.values()).sort((a, b) => {
        if (a.hasCurrent !== b.hasCurrent) return a.hasCurrent ? -1 : 1;
        if (a.onlineCount !== b.onlineCount) return b.onlineCount - a.onlineCount;
        return b.offlineCount - a.offlineCount;
    });

    return {
        total: merged.length,
        onlineTotal,
        offlineTotal,
        clients,
        sessions: merged
    };
}

/**
 * 融合下线单个在线会话，并同步解绑或级联移除对应设备记录
 */
export async function revokeUnifiedSession(uid, sessionId, { removeDevice = false } = {}) {
    const res = await revokeUserSession(uid, sessionId);
    const removedDevice = await handleSessionRevoked(uid, res.hash, {
        clientId: res.clientId,
        deviceId: res.deviceId,
        removeDevice: Boolean(removeDevice)
    });
    disconnectNotificationStreams({
        uid,
        clientId: res.clientId || undefined,
        deviceId: res.deviceId || undefined
    });
    return {
        success: true,
        sessionId: res.sessionId,
        clientId: res.clientId,
        removedDevice
    };
}

/**
 * 按客户端批量下线在线会话（可选保留当前会话，可选联动删除设备记录）
 */
export async function revokeUnifiedClientSessions(uid, clientId, { keepCurrent = true, currentHash = '', removeDevices = false } = {}) {
    const res = await revokeClientSessions(uid, clientId, { keepCurrent, currentHash });
    for (const item of res.revokedItems || []) {
        await handleSessionRevoked(uid, item.hash, {
            clientId: item.clientId,
            deviceId: item.deviceId,
            removeDevice: Boolean(removeDevices)
        });
        disconnectNotificationStreams({
            uid,
            clientId: item.clientId || clientId,
            deviceId: item.deviceId || undefined
        });
    }
    if (!keepCurrent) {
        disconnectNotificationStreams({ uid, clientId });
    }
    return {
        success: true,
        clientId: res.clientId,
        revokedCount: res.revokedCount
    };
}

/**
 * 一键下线除当前会话外的全部其他端活跃会话（可选联动删除设备记录）
 */
export async function revokeUnifiedOtherSessions(uid, currentHash = '', { removeDevices = false } = {}) {
    const res = await revokeOtherUserSessions(uid, currentHash);
    for (const item of res.revokedItems || []) {
        await handleSessionRevoked(uid, item.hash, {
            clientId: item.clientId,
            deviceId: item.deviceId,
            removeDevice: Boolean(removeDevices)
        });
        disconnectNotificationStreams({
            uid,
            clientId: item.clientId || undefined,
            deviceId: item.deviceId || undefined
        });
    }
    return {
        success: true,
        revokedCount: res.revokedCount
    };
}

export default {
    inferMagicBookClientId,
    fallbackDeviceMetaFromUa,
    upsertDeviceBinding,
    revokePreviousDeviceToken,
    assertDeviceAuthorized,
    touchDeviceActiveTime,
    listRawUserDevices,
    listMagicBookDevices,
    listUnifiedUserSessions,
    revokeUnifiedSession,
    revokeUnifiedClientSessions,
    revokeUnifiedOtherSessions,
    renameUserDevice,
    removeUserDevice,
    removeDeviceByIdCompat,
    handleSessionRevoked,
    clearAllDeviceTokensForUid,
    resetTouchThrottleForTest
};
