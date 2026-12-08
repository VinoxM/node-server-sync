import crypto from 'node:crypto';
import { RedisAuthorizationStore } from "./authorizationStore.js";
import { aesCrypto } from "#core/instance/aesCrypto.js";
import { AUTH_CLIENT_META, NEED_AUTH_CLIENT } from "#common/constants/authorizationConst.js";
import {
    getRequestClientIdAndClientSecret,
    getRequestDeviceId,
    getRequestTokenHash
} from "#utils/requestUtil.js";

/**
 * @typedef {import('#types/authorizationTypes.d.ts').UserInfo} UserInfo
 * @typedef {import('#types/routeTypes.d.ts').ApiRequest} ApiRequest
 * @typedef {import('#types/routeTypes.d.ts').ApiResponse} ApiResponse
 */

/** @type {RedisAuthorizationStore} 全局授权 Token 存储实例 */
const authTokenStore = new RedisAuthorizationStore();

/**
 * 初始化授权 Token 存储器与 Redis 同步机制
 */
export const initializeAuthTokenStore = () => authTokenStore.initialize();

/**
 * 判断指定客户端是否启用严格设备绑定模式：
 * - `auth.deviceBinding.mode === 'strict'`：全站强制要求 device-id；
 * - `auth.deviceBinding.strictClients` 包含该 clientId：按客户端灰度强制；
 * - 默认 `'conditional'`：JWT 含 deviceId 时必校请求头，不含 deviceId 的老 Token 兼容放行。
 * @param {string} [clientId='']
 * @returns {boolean}
 */
export function isStrictDeviceBinding(clientId = '') {
    const cfg = __env?.get?.('auth.deviceBinding', null) || __env?.get?.('auth', {})?.deviceBinding || {};
    if (String(cfg?.mode || 'conditional').toLowerCase() === 'strict') {
        return true;
    }
    const strictClients = Array.isArray(cfg?.strictClients) ? cfg.strictClients : [];
    return Boolean(clientId && strictClients.includes(clientId));
}

/**
 * 为指定用户信息载荷生成 Token
 * @param {UserInfo} payload - 用户信息
 * @param {string|number} [expire] - 过期时间
 * @returns {Promise<string>} Token Hash 句柄
 */
export const createToken = async (payload, expire) => authTokenStore.generateToken(payload, expire);

/**
 * 校验 Token Hash 的合法性
 * @param {string} token - Token Hash 句柄
 * @param {(userInfo: UserInfo) => void} [callback] - 成功回调
 * @returns {Promise<boolean>}
 */
export const verifyToken = async (token, callback) => authTokenStore.verifyToken(token, callback);

/**
 * 删除指定的 Token Hash（单点注销）
 * @param {string} token - Token Hash 句柄
 * @returns {Promise<void>}
 */
export const deleteToken = async token => authTokenStore.deleteToken(token);

/**
 * 删除指定用户的所有 Token（全平台强制下线）
 * @param {number} uid - 用户 ID
 * @returns {Promise<void>}
 */
export const deleteTokenByUid = async uid => authTokenStore.deleteTokenByUid(uid);

/**
 * 将内部 Bearer Token Hash 映射为不可逆脱敏 sessionId（绝不向前端暴露原始凭证）
 * @param {string} hash
 * @returns {string}
 */
export const toSessionId = (hash) => {
    return crypto.createHash('sha256').update(`session:${String(hash ?? '')}`, 'utf8').digest('hex').slice(0, 16);
};

export const ALL_KNOWN_CLIENTS = Object.freeze(Object.values(NEED_AUTH_CLIENT));

/**
 * 查询指定用户的原始活跃会话（包含内部 hash 供 account 融合设备匹配使用，禁止直接返回给前端）
 * @param {number} uid
 * @param {string} [currentHash='']
 */
export async function listRawActiveSessions(uid, currentHash = '') {
    const rawSessions = await authTokenStore.listTokensByUid(uid, ALL_KNOWN_CLIENTS);
    return rawSessions.map((item) => {
        const meta = AUTH_CLIENT_META[item.clientId] || { label: item.clientId, category: 'other' };
        return {
            hash: item.hash,
            sessionId: toSessionId(item.hash),
            clientId: item.clientId,
            clientLabel: meta.label,
            clientCategory: meta.category,
            deviceId: item.deviceId || null,
            isCurrent: Boolean(currentHash && item.hash === currentHash),
            issuedAt: item.issuedAt,
            expiresAt: item.expiresAt,
            lastActiveAt: item.lastActiveAt,
            loginIp: item.loginIp,
            userAgent: item.userAgent
        };
    }).sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
        return Date.parse(b.lastActiveAt || 0) - Date.parse(a.lastActiveAt || 0);
    });
}

/**
 * 列出指定用户在全端（各客户端）的活跃登录会话（脱敏，全量 camelCase）
 * @param {number} uid
 * @param {string} [currentHash='']
 */
export async function listUserSessions(uid, currentHash = '') {
    const raw = await listRawActiveSessions(uid, currentHash);
    const sessions = raw.map(({ hash: _hash, ...rest }) => rest);
    return {
        total: sessions.length,
        sessions
    };
}

/**
 * 精确下线指定用户的单个会话（仅允许在当前 uid 自己的活跃会话内匹配，防越权）
 * @param {number} uid
 * @param {string} sessionId
 */
export async function revokeUserSession(uid, sessionId) {
    const cleanId = String(sessionId ?? '').trim();
    if (!cleanId) {
        __throwMessage('sessionId is required.', -1, 400);
    }
    const rawSessions = await authTokenStore.listTokensByUid(uid, ALL_KNOWN_CLIENTS);
    const matched = rawSessions.find((item) => toSessionId(item.hash) === cleanId);
    if (!matched) {
        __throwMessage('Session not found.', -1, 404);
    }
    await authTokenStore.deleteToken(matched.hash);
    return {
        success: true,
        sessionId: cleanId,
        clientId: matched.clientId,
        deviceId: matched.deviceId || null,
        hash: matched.hash
    };
}

/**
 * 下线指定用户在某一客户端下的全部会话（支持保留当前请求会话）
 * @param {number} uid
 * @param {string} clientId
 * @param {{ keepCurrent?: boolean, currentHash?: string }} [options={}]
 */
export async function revokeClientSessions(uid, clientId, { keepCurrent = true, currentHash = '' } = {}) {
    const cleanClient = String(clientId ?? '').trim();
    if (!cleanClient || !ALL_KNOWN_CLIENTS.includes(cleanClient)) {
        __throwMessage(`Unsupported clientId: ${cleanClient}`, -1, 400);
    }
    const rawSessions = await authTokenStore.listTokensByUid(uid, [cleanClient]);
    const revokedItems = [];
    for (const item of rawSessions) {
        if (keepCurrent && currentHash && item.hash === currentHash) {
            continue;
        }
        await authTokenStore.deleteToken(item.hash);
        revokedItems.push({ hash: item.hash, clientId: item.clientId, deviceId: item.deviceId || null });
    }
    return {
        success: true,
        clientId: cleanClient,
        revokedCount: revokedItems.length,
        revokedItems
    };
}

/**
 * 一键下线当前用户除当前会话外的全部其他端活跃会话
 * @param {number} uid
 * @param {string} currentHash
 */
export async function revokeOtherUserSessions(uid, currentHash = '') {
    const rawSessions = await authTokenStore.listTokensByUid(uid, ALL_KNOWN_CLIENTS);
    const revokedItems = [];
    for (const item of rawSessions) {
        if (currentHash && item.hash === currentHash) {
            continue;
        }
        await authTokenStore.deleteToken(item.hash);
        revokedItems.push({ hash: item.hash, clientId: item.clientId, deviceId: item.deviceId || null });
    }
    return {
        success: true,
        revokedCount: revokedItems.length,
        revokedItems
    };
}

/**
 * 使用 AES 加密敏感字符串（如 Token 密文）
 * @param {string} str - 明文字符串
 * @returns {string} 密文
 */
export const encryptData = str => aesCrypto.encrypt(str);

/**
 * 使用 AES 解密密文字符串
 * @param {string} str - 密文字符串
 * @returns {string} 明文
 */
export const decryptData = str => aesCrypto.decrypt(str);

/**
 * 从 Express 请求中解析并校验用户身份信息（含 client-id 与 device-id 双重一致性校验）
 * @param {ApiRequest} req - HTTP Request
 * @returns {Promise<UserInfo|null>} 用户载荷对象，校验失败返回 null
 */
export const decodeAuthorization = async (req) => {
    if (req.userInfo) return req.userInfo;
    const token = getRequestTokenHash(req);
    try {
        const clientId = verifyClient(req);
        const reqDeviceId = getRequestDeviceId(req);
        const strictBinding = isStrictDeviceBinding(clientId);

        let userInfo = null;
        if (__isNotBlank(token) && await verifyToken(token, decode => {
            if (decode.clientId !== clientId) {
                __throwMessage('Invalid token.');
            }
            if (decode.deviceId) {
                if (!reqDeviceId || reqDeviceId !== decode.deviceId) {
                    __throwMessage('Device mismatch.');
                }
            } else if (strictBinding) {
                __throwMessage('Device binding required.');
            }
            userInfo = decode;
        })) {
            return userInfo;
        }
    } catch (ignored) {
    }
    return null;
};

/**
 * 校验请求头中的客户端标识与通信密钥 (ClientId & ClientSecret)
 * @param {ApiRequest} req - HTTP Request
 * @returns {string} 校验合法的 clientId
 * @throws {object} 校验失败抛出错误信息
 */
export const verifyClient = req => {
    const { clientId, clientSecret } = getRequestClientIdAndClientSecret(req);
    __isAnyBlank(clientId, clientSecret) && __throwMessage('Client is blank.');
    const allowedClients = __env.get('auth.allowedClients', []);
    __isEmptyArray(allowedClients) && __throwMessage('Client not configure.');
    for (const client of allowedClients) {
        if (client?.id === clientId && btoa(client?.secret ?? '') === clientSecret) {
            return clientId;
        }
    }
    __throwMessage('Client not supported.');
};
