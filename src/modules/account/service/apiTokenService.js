import crypto from 'node:crypto';
import apiTokenRep from '../repository/apiTokenRep.js';
import {
    ALLOWED_API_TOKEN_SCOPES,
    API_TOKEN_CONFIG,
    API_TOKEN_PREFIX,
    API_TOKEN_SCOPES
} from '../constants/apiTokenConst.js';

/** 校验短缓存: tokenHash -> { record, expiresAt } */
const verifyCache = new Map();

/** last_used 节流记录: tokenId -> lastTouchedMs */
const lastTouchedMap = new Map();

const sha256Hex = (raw) => crypto.createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex');

const parseScopes = (raw) => {
    if (Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
};

const formatTokenMeta = (row) => ({
    id: row.id,
    name: row.name,
    token_prefix: row.tokenPrefix,
    scopes: parseScopes(row.scopes),
    last_used_time: row.lastUsedTime || null,
    last_used_ip: row.lastUsedIp || null,
    expire_time: row.expireTime || null,
    is_revoked: Number(row.isRevoked) ? 1 : 0,
    create_time: row.createTime
});

/**
 * 归一化并校验 scopes 入参
 * @param {Array<string>} rawScopes
 * @returns {Array<string>}
 */
function normalizeScopes(rawScopes) {
    if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
        return [API_TOKEN_SCOPES.TODO_READ, API_TOKEN_SCOPES.TODO_WRITE];
    }
    const deduped = Array.from(new Set(rawScopes.map((s) => String(s || '').trim()).filter(Boolean)));
    if (deduped.length === 0) {
        __throwMessage('At least one valid scope is required.', -1, 400);
    }
    for (const scope of deduped) {
        if (!ALLOWED_API_TOKEN_SCOPES.includes(scope)) {
            __throwMessage(`Unsupported scope: ${scope}`, -1, 400);
        }
    }
    // 拥有写权限时隐含允许读权限，避免 Agent 无法定位页签
    if (deduped.includes(API_TOKEN_SCOPES.TODO_WRITE) && !deduped.includes(API_TOKEN_SCOPES.TODO_READ)) {
        deduped.unshift(API_TOKEN_SCOPES.TODO_READ);
    }
    return deduped;
}

/**
 * 清理进程内校验缓存（供单元测试或吊销时调用）
 */
export function clearApiTokenCache() {
    verifyCache.clear();
    lastTouchedMap.clear();
}

/**
 * 为当前登录用户签发一条新的个人访问令牌（仅本次返回明文 token）
 * @param {number} uid
 * @param {{ name?: string, scopes?: Array<string>, expire_days?: number|null, expireDays?: number|null }} [payload={}]
 */
export async function createApiToken(uid, payload = {}) {
    const cleanName = String(payload?.name ?? '').trim();
    if (!cleanName) {
        __throwMessage('Token name is required.', -1, 400);
    }
    if (cleanName.length > API_TOKEN_CONFIG.MAX_NAME_LENGTH) {
        __throwMessage(`Token name exceeds ${API_TOKEN_CONFIG.MAX_NAME_LENGTH} characters.`, -1, 400);
    }

    const scopes = normalizeScopes(payload?.scopes);

    const rawExpireDays = payload?.expire_days !== undefined ? payload.expire_days : payload?.expireDays;
    let expireTime = null;
    if (rawExpireDays !== undefined && rawExpireDays !== null && rawExpireDays !== '') {
        const days = Number(rawExpireDays);
        if (!Number.isFinite(days) || !Number.isInteger(days) || days < API_TOKEN_CONFIG.MIN_EXPIRE_DAYS || days > API_TOKEN_CONFIG.MAX_EXPIRE_DAYS) {
            __throwMessage(
                `expire_days must be an integer between ${API_TOKEN_CONFIG.MIN_EXPIRE_DAYS} and ${API_TOKEN_CONFIG.MAX_EXPIRE_DAYS}, or null.`,
                -1,
                400
            );
        }
        expireTime = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    }

    const activeCount = await apiTokenRep.countActiveByUid(uid);
    if (activeCount >= API_TOKEN_CONFIG.MAX_ACTIVE_TOKENS_PER_USER) {
        __throwMessage(`Active API tokens limit reached (max ${API_TOKEN_CONFIG.MAX_ACTIVE_TOKENS_PER_USER}).`, -1, 400);
    }

    const id = crypto.randomUUID();
    const prefixHex = crypto.randomBytes(4).toString('hex');
    const secretPart = crypto.randomBytes(32).toString('base64url');
    const tokenPrefix = `${API_TOKEN_PREFIX}${prefixHex}`;
    const rawToken = `${tokenPrefix}_${secretPart}`;
    const tokenHash = sha256Hex(rawToken);
    const createTime = new Date().toISOString();

    await apiTokenRep.insertToken({
        id,
        uid,
        name: cleanName,
        tokenPrefix,
        tokenHash,
        scopes: JSON.stringify(scopes),
        expireTime,
        createTime
    });

    return {
        id,
        name: cleanName,
        token_prefix: tokenPrefix,
        token: rawToken,
        scopes,
        expire_time: expireTime,
        create_time: createTime
    };
}

/**
 * 列举当前用户的个人访问令牌（脱敏，绝不返回哈希或明文）
 * @param {number} uid
 * @param {{ include_revoked?: boolean, includeRevoked?: boolean }} [options={}]
 */
export async function listApiTokens(uid, options = {}) {
    const includeRevoked = Boolean(options?.include_revoked ?? options?.includeRevoked);
    const res = await apiTokenRep.selectByUid(uid, includeRevoked);
    const rows = res?.data || [];
    return {
        tokens: rows.map(formatTokenMeta)
    };
}

/**
 * 吊销当前用户的指定令牌（即刻清除校验缓存）
 * @param {number} uid
 * @param {string} id
 */
export async function revokeApiToken(uid, id) {
    if (__isBlank(id)) {
        __throwMessage('Token id is required.', -1, 400);
    }
    const existing = await apiTokenRep.selectByUidAndId(uid, id);
    if (!existing) {
        __throwMessage('API token not found.', -1, 404);
    }
    await apiTokenRep.revokeByUidAndId(uid, id);
    if (existing.tokenHash) {
        verifyCache.delete(existing.tokenHash);
    }
    lastTouchedMap.delete(id);
    return {
        success: true,
        id
    };
}

/**
 * 校验 PAT 原始令牌并解析绑定用户与权限范围
 * @param {string} rawToken
 * @param {string} [clientIp='']
 * @returns {Promise<{ id: string, uid: number, name: string, tokenPrefix: string, scopes: string[] } | null>}
 */
export async function verifyApiToken(rawToken, clientIp = '') {
    if (typeof rawToken !== 'string' || !rawToken.startsWith(API_TOKEN_PREFIX) || rawToken.length < 24) {
        return null;
    }
    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();

    let record = null;
    const cached = verifyCache.get(tokenHash);
    if (cached && cached.expiresAt > now) {
        record = cached.record;
    } else {
        const row = await apiTokenRep.selectByHash(tokenHash);
        if (!row) {
            return null;
        }
        record = {
            id: row.id,
            uid: Number(row.uid),
            name: row.name,
            tokenPrefix: row.tokenPrefix,
            scopes: parseScopes(row.scopes),
            expireTime: row.expireTime ? Date.parse(row.expireTime) : null,
            isRevoked: Number(row.isRevoked) ? 1 : 0
        };
        verifyCache.set(tokenHash, {
            record,
            expiresAt: now + API_TOKEN_CONFIG.VERIFY_CACHE_TTL_MS
        });
    }

    if (!record || record.isRevoked === 1) {
        return null;
    }
    if (record.expireTime && Number.isFinite(record.expireTime) && record.expireTime <= now) {
        verifyCache.delete(tokenHash);
        return null;
    }

    // 异步节流回写 last_used_time 与来源 IP，不阻塞主请求
    const lastTouched = lastTouchedMap.get(record.id) || 0;
    if (now - lastTouched >= API_TOKEN_CONFIG.TOUCH_THROTTLE_MS) {
        lastTouchedMap.set(record.id, now);
        Promise.resolve(apiTokenRep.touchLastUsed(record.id, clientIp)).catch((err) => {
            __log?.warn?.('[ApiToken] Failed to touch last_used_time:', err);
        });
    }

    return {
        id: record.id,
        uid: record.uid,
        name: record.name,
        tokenPrefix: record.tokenPrefix,
        scopes: record.scopes
    };
}

export default {
    createApiToken,
    listApiTokens,
    revokeApiToken,
    verifyApiToken,
    clearApiTokenCache
};
