import crypto from 'node:crypto';
import { RedisAuthorizationStore } from "./authorizationStore.js";
import { aesCrypto } from "#core/instance/aesCrypto.js";
import { AUTH_CLIENT_META, NEED_AUTH_CLIENT } from "#common/constants/authorizationConst.js";
import { getRequestClientIdAndClientSecret, getRequestTokenHash } from "#utils/requestUtil.js";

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
 * 将内部 Bearer Token Hash 映射为不可逆脱敏 session_id（绝不向前端暴露原始凭证）
 * @param {string} hash
 * @returns {string}
 */
export const toSessionId = (hash) => {
    return crypto.createHash('sha256').update(`session:${String(hash ?? '')}`, 'utf8').digest('hex').slice(0, 16);
};

const ALL_KNOWN_CLIENTS = Object.freeze(Object.values(NEED_AUTH_CLIENT));

/**
 * 列出指定用户在全端（各客户端）的活跃登录会话（脱敏，按当前会话与最近活跃度倒序）
 * @param {number} uid
 * @param {string} [currentHash='']
 */
export async function listUserSessions(uid, currentHash = '') {
    const rawSessions = await authTokenStore.listTokensByUid(uid, ALL_KNOWN_CLIENTS);
    const sessions = rawSessions.map((item) => {
        const meta = AUTH_CLIENT_META[item.clientId] || { label: item.clientId, category: 'other' };
        return {
            session_id: toSessionId(item.hash),
            client_id: item.clientId,
            client_label: meta.label,
            client_category: meta.category,
            is_current: Boolean(currentHash && item.hash === currentHash),
            issued_at: item.issuedAt,
            expires_at: item.expiresAt,
            last_active_at: item.lastActiveAt,
            login_ip: item.loginIp,
            user_agent: item.userAgent
        };
    }).sort((a, b) => {
        if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
        return Date.parse(b.last_active_at || 0) - Date.parse(a.last_active_at || 0);
    });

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
        __throwMessage('session_id is required.', -1, 400);
    }
    const rawSessions = await authTokenStore.listTokensByUid(uid, ALL_KNOWN_CLIENTS);
    const matched = rawSessions.find((item) => toSessionId(item.hash) === cleanId);
    if (!matched) {
        __throwMessage('Session not found.', -1, 404);
    }
    await authTokenStore.deleteToken(matched.hash);
    return {
        success: true,
        session_id: cleanId,
        client_id: matched.clientId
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
        __throwMessage(`Unsupported client_id: ${cleanClient}`, -1, 400);
    }
    const rawSessions = await authTokenStore.listTokensByUid(uid, [cleanClient]);
    let revokedCount = 0;
    for (const item of rawSessions) {
        if (keepCurrent && currentHash && item.hash === currentHash) {
            continue;
        }
        await authTokenStore.deleteToken(item.hash);
        revokedCount++;
    }
    return {
        success: true,
        client_id: cleanClient,
        revoked_count: revokedCount
    };
}

/**
 * 一键下线当前用户除当前会话外的全部其他端活跃会话
 * @param {number} uid
 * @param {string} currentHash
 */
export async function revokeOtherUserSessions(uid, currentHash = '') {
    const rawSessions = await authTokenStore.listTokensByUid(uid, ALL_KNOWN_CLIENTS);
    let revokedCount = 0;
    for (const item of rawSessions) {
        if (currentHash && item.hash === currentHash) {
            continue;
        }
        await authTokenStore.deleteToken(item.hash);
        revokedCount++;
    }
    return {
        success: true,
        revoked_count: revokedCount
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
 * 从 Express 请求中解析并校验用户身份信息
 * @param {ApiRequest} req - HTTP Request
 * @returns {Promise<UserInfo|null>} 用户载荷对象，校验失败返回 null
 */
export const decodeAuthorization = async (req) => {
    if (req.userInfo) return req.userInfo;
    const token = getRequestTokenHash(req);
    try {
        const clientId = verifyClient(req);
        let userInfo = null;
        if (__isNotBlank(token) && await verifyToken(token, decode => {
            if (decode.clientId === clientId) {
                userInfo = decode;
            } else {
                __throwMessage(`Invalid token.`);
            }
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