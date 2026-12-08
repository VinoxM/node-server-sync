import crypto from 'node:crypto';
import apiTokenRep from '../repository/apiTokenRep.js';
import {
    ALLOWED_API_TOKEN_SCOPES,
    API_TOKEN_CONFIG,
    API_TOKEN_PREFIX,
    API_TOKEN_SCOPE_DEFINITIONS,
    API_TOKEN_SCOPE_MAP,
    DEFAULT_API_TOKEN_SCOPES
} from '../constants/apiTokenConst.js';
import {
    expandImpliedPermissions,
    hasAllPermissions,
    intersectScopesWithPermissions
} from '../utils/rbacUtil.js';
import { resolveUserAccess } from './rbacService.js';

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
 * 校验客户端是否有权签发目标 Scope
 * @param {string} scope
 * @param {string|null|undefined} clientId
 * @returns {boolean}
 */
function isScopeAllowedForClient(scope, clientId) {
    const def = API_TOKEN_SCOPE_MAP[scope];
    if (!def) return false;
    if (!clientId || !Array.isArray(def.allowedClients) || def.allowedClients.length === 0) {
        return true;
    }
    return def.allowedClients.includes(clientId);
}

/**
 * 校验当前用户是否同时满足客户端白名单与自身 RBAC 权限约束
 * @param {string} scope
 * @param {{ clientId?: string, userPermissions?: string[]|null }} context
 * @returns {boolean}
 */
function isScopeIssuableInContext(scope, { clientId, userPermissions }) {
    if (!isScopeAllowedForClient(scope, clientId)) {
        return false;
    }
    if (Array.isArray(userPermissions)) {
        return hasAllPermissions(userPermissions, scope);
    }
    return true;
}

/**
 * 归一化并校验 scopes 入参（支持展开 implies、按 clientId 校验客户端白名单、按 userPermissions 校验用户自身权限边界）
 * @param {Array<string>} rawScopes
 * @param {{ clientId?: string, userPermissions?: string[]|null }} [options={}]
 * @returns {Array<string>}
 */
function normalizeScopes(rawScopes, { clientId, userPermissions = null } = {}) {
    let requested;
    if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
        requested = DEFAULT_API_TOKEN_SCOPES.filter((scope) =>
            isScopeIssuableInContext(scope, { clientId, userPermissions })
        );
        if (requested.length === 0) {
            __throwMessage('No default scope is available for current client or user.', -1, 403);
        }
    } else {
        requested = Array.from(new Set(rawScopes.map((s) => String(s || '').trim()).filter(Boolean)));
        if (requested.length === 0) {
            __throwMessage('At least one valid scope is required.', -1, 400);
        }
        for (const scope of requested) {
            if (!ALLOWED_API_TOKEN_SCOPES.includes(scope)) {
                __throwMessage(`Unsupported scope: ${scope}`, -1, 400);
            }
            if (!isScopeAllowedForClient(scope, clientId)) {
                __throwMessage(`Current client is not permitted to issue scope: ${scope}`, -1, 403);
            }
            if (Array.isArray(userPermissions) && !hasAllPermissions(userPermissions, scope)) {
                __throwMessage(`Current user lacks permission to issue scope: ${scope}`, -1, 403);
            }
        }
    }

    // 仅保留属于 PAT 白名单的隐含依赖权限
    const expanded = expandImpliedPermissions(requested).filter((scope) =>
        ALLOWED_API_TOKEN_SCOPES.includes(scope)
    );
    for (const scope of expanded) {
        if (!isScopeAllowedForClient(scope, clientId)) {
            __throwMessage(`Current client is not permitted to issue implied scope: ${scope}`, -1, 403);
        }
        if (Array.isArray(userPermissions) && !hasAllPermissions(userPermissions, scope)) {
            __throwMessage(`Current user lacks permission to issue implied scope: ${scope}`, -1, 403);
        }
    }
    return expanded;
}

/**
 * 列出当前客户端与当前用户有权签发的 PAT Scope 元数据列表
 * 兼容旧签名 listAvailableScopes(clientId) 与新签名 listAvailableScopes({ clientId, permissions })
 * @param {string | { clientId?: string, permissions?: string[]|null }} [clientOrOptions]
 */
export function listAvailableScopes(clientOrOptions) {
    const clientId = typeof clientOrOptions === 'string'
        ? clientOrOptions
        : clientOrOptions?.clientId;
    const userPermissions = typeof clientOrOptions === 'object' && clientOrOptions !== null
        ? clientOrOptions.permissions ?? null
        : null;

    const scopes = API_TOKEN_SCOPE_DEFINITIONS
        .filter((def) => isScopeIssuableInContext(def.scope, { clientId, userPermissions }))
        .map((def) => ({
            scope: def.scope,
            group: def.group,
            label: def.label,
            description: def.description,
            implies: [...def.implies]
        }));
    return { scopes };
}

/**
 * 清理进程内校验缓存（供单元测试或吊销时调用）
 */
export function clearApiTokenCache() {
    verifyCache.clear();
    lastTouchedMap.clear();
}

/**
 * 立即失效指定用户的全部 PAT 内存校验缓存（用于用户角色降权后即时回收权限）
 * @param {number} uid
 */
export function invalidateApiTokenCacheByUid(uid) {
    const targetUid = Number(uid);
    if (!Number.isFinite(targetUid)) return;
    for (const [hash, entry] of verifyCache.entries()) {
        if (Number(entry?.record?.uid) === targetUid) {
            verifyCache.delete(hash);
        }
    }
}

/**
 * 为当前登录用户签发一条新的个人访问令牌（仅本次返回明文 token）
 * @param {number} uid
 * @param {{ name?: string, scopes?: Array<string>, expire_days?: number|null, expireDays?: number|null }} [payload={}]
 * @param {{ clientId?: string, permissions?: string[]|null }} [options={}]
 */
export async function createApiToken(uid, payload = {}, options = {}) {
    const cleanName = String(payload?.name ?? '').trim();
    if (!cleanName) {
        __throwMessage('Token name is required.', -1, 400);
    }
    if (cleanName.length > API_TOKEN_CONFIG.MAX_NAME_LENGTH) {
        __throwMessage(`Token name exceeds ${API_TOKEN_CONFIG.MAX_NAME_LENGTH} characters.`, -1, 400);
    }

    let userPermissions = Array.isArray(options?.permissions) ? options.permissions : null;
    if (userPermissions === null && Number.isFinite(Number(uid)) && Number(uid) > 0) {
        try {
            const access = await resolveUserAccess(uid);
            userPermissions = access.permissions;
        } catch (err) {
            // 仅在极端无数据库环境下容错，正常环境必然成功
            __log?.warn?.('[ApiToken] resolveUserAccess failed during token creation:', err?.message || err);
        }
    }

    const scopes = normalizeScopes(payload?.scopes, {
        clientId: options?.clientId,
        userPermissions
    });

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
 * 校验 PAT 原始令牌并解析绑定用户、角色与实时有效权限范围 (`token.scopes ∩ user.effectivePermissions`)
 * @param {string} rawToken
 * @param {string} [clientIp='']
 * @returns {Promise<{ id: string, uid: number, name: string, tokenPrefix: string, roles: string[], scopes: string[] } | null>}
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

    // 与用户当前账号状态及最新角色权限取交集：用户被禁用/硬删后 PAT 立即无效，降权后自动裁切权限
    const access = await resolveUserAccess(record.uid);
    if (!access.exists || !access.isActive) {
        return null;
    }
    const effectiveScopes = intersectScopesWithPermissions(record.scopes, access.permissions);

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
        roles: access.roles,
        scopes: effectiveScopes
    };
}

export default {
    createApiToken,
    listApiTokens,
    listAvailableScopes,
    revokeApiToken,
    verifyApiToken,
    clearApiTokenCache,
    invalidateApiTokenCacheByUid
};
