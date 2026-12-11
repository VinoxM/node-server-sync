import crypto from 'node:crypto';

export const AUTH_TICKET_PURPOSE = Object.freeze({
    SSE: 'sse',
    WS: 'ws',
    HTTP_DOWNLOAD: 'http-download'
});

export const ALLOWED_TICKET_PURPOSES = Object.freeze(Object.values(AUTH_TICKET_PURPOSE));
const ALLOWED_PURPOSE_SET = new Set(ALLOWED_TICKET_PURPOSES);

const TICKET_KEY_PREFIX = 'auth:ticket:';
const TICKET_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const DEFAULT_TICKET_TTL_SECONDS = 30;
const MIN_TICKET_TTL_SECONDS = 5;
const MAX_TICKET_TTL_SECONDS = 60;
const MAX_MEMORY_TICKETS = 2000;

/** @type {Map<string, { payload: Record<string, any>, expiresAt: number }>} 进程内熔断降级/单测隔离兜底存储 */
const memoryTickets = new Map();

/**
 * 抛出标准业务异常（兼容未注入 globalThis.__throwMessage 的纯单测环境）
 * @param {string} msg
 * @param {number} code
 * @param {number} status
 */
function throwTicketError(msg, code, status) {
    if (typeof globalThis.__throwMessage === 'function') {
        globalThis.__throwMessage(msg, code, status);
    }
    const err = new Error(msg);
    err.msg = msg;
    err.code = code;
    err.status = status;
    throw err;
}

/**
 * 归一化 IP 用于票据客户端一致性核对（将 IPv6 回环 ::1 与 127.0.0.1 视为等价回环地址）
 * @param {string | null | undefined} rawIp
 * @returns {string}
 */
function normalizeTicketIp(rawIp) {
    const clean = typeof rawIp === 'string' ? rawIp.trim() : '';
    if (!clean || clean === 'Unknown') return '';
    if (clean === '::1') return '127.0.0.1';
    return clean;
}

/**
 * 归一化 HTTP 下载目标键（如 GET:/foo -> get:/foo，保留路径大小写）
 * @param {string} rawTarget
 * @returns {string}
 */
function normalizeHttpTarget(rawTarget) {
    const clean = String(rawTarget || '').trim();
    const colonIdx = clean.indexOf(':');
    if (colonIdx > 0 && clean.slice(colonIdx + 1).startsWith('/')) {
        return `${clean.slice(0, colonIdx).toLowerCase()}:${clean.slice(colonIdx + 1)}`;
    }
    return clean;
}

/**
 * 清理本地降级 Map 中的过期条目并控制容量上限
 */
function sweepMemoryTickets(now = Date.now()) {
    for (const [key, entry] of memoryTickets.entries()) {
        if (!entry || entry.expiresAt <= now) {
            memoryTickets.delete(key);
        }
    }
    while (memoryTickets.size >= MAX_MEMORY_TICKETS) {
        const oldestKey = memoryTickets.keys().next().value;
        if (!oldestKey) break;
        memoryTickets.delete(oldestKey);
    }
}

/**
 * 签发通用一次性短效 Ticket（30 秒 TTL，仅存身份与作用域，绝不缓存旧权限）
 * @param {{
 *   uid: number,
 *   uname?: string,
 *   clientId?: string,
 *   deviceId?: string,
 *   purpose: 'sse' | 'ws' | 'http-download',
 *   target: string,
 *   resourceId?: string | number | null,
 *   ip?: string,
 *   ttlSeconds?: number,
 *   ttlMs?: number
 * }} params
 * @returns {Promise<{
 *   ticket: string,
 *   purpose: 'sse' | 'ws' | 'http-download',
 *   target: string,
 *   resourceId: string | null,
 *   expiresIn: number,
 *   expiresAt: string
 * }>}
 */
export async function issueAuthTicket(params = {}) {
    const uid = Number(params.uid);
    if (!Number.isInteger(uid) || uid <= 0) {
        throwTicketError('Permission denied.', -401, 401);
    }

    const purpose = typeof params.purpose === 'string' ? params.purpose.trim() : '';
    if (!ALLOWED_PURPOSE_SET.has(purpose)) {
        throwTicketError(`Unsupported ticket purpose. Allowed: ${ALLOWED_TICKET_PURPOSES.join(', ')}.`, -400, 400);
    }

    const rawTarget = typeof params.target === 'string' ? params.target.trim() : '';
    if (!rawTarget || rawTarget.length > 256) {
        throwTicketError('Ticket target is required and must be within 256 characters.', -400, 400);
    }
    const target = purpose === AUTH_TICKET_PURPOSE.HTTP_DOWNLOAD
        ? normalizeHttpTarget(rawTarget)
        : rawTarget;

    let resourceId = null;
    if (params.resourceId !== undefined && params.resourceId !== null && String(params.resourceId).trim() !== '') {
        const cleanResId = String(params.resourceId).trim();
        if (cleanResId.length > 128) {
            throwTicketError('Ticket resourceId must be within 128 characters.', -400, 400);
        }
        resourceId = cleanResId;
    }

    const parsedTtlSec = Number(params.ttlSeconds);
    const ttlSeconds = Number.isInteger(parsedTtlSec)
        ? Math.min(Math.max(parsedTtlSec, MIN_TICKET_TTL_SECONDS), MAX_TICKET_TTL_SECONDS)
        : DEFAULT_TICKET_TTL_SECONDS;
    const ttlMs = Number.isFinite(params.ttlMs) && params.ttlMs > 0
        ? Math.floor(params.ttlMs)
        : ttlSeconds * 1000;

    const now = Date.now();
    const expiresAt = now + ttlMs;
    const ticket = crypto.randomBytes(32).toString('hex');
    const payload = {
        uid,
        uname: typeof params.uname === 'string' ? params.uname.trim() : '',
        clientId: typeof params.clientId === 'string' ? params.clientId.trim() : '',
        deviceId: typeof params.deviceId === 'string' ? params.deviceId.trim() : '',
        purpose,
        target,
        resourceId,
        ip: normalizeTicketIp(params.ip),
        issuedAt: now,
        expiresAt
    };

    const redisClient = globalThis.__redisClient;
    let storedInRedis = false;
    if (redisClient && typeof redisClient.set === 'function' && !Number.isFinite(params.ttlMs)) {
        const setRes = await redisClient.set(`${TICKET_KEY_PREFIX}${ticket}`, JSON.stringify(payload), ttlSeconds);
        storedInRedis = setRes?.code === 0;
    }

    if (!storedInRedis) {
        sweepMemoryTickets(now);
        memoryTickets.set(ticket, { payload, expiresAt });
    }

    return {
        ticket,
        purpose,
        target,
        resourceId,
        expiresIn: ttlSeconds,
        expiresAt: new Date(expiresAt).toISOString()
    };
}

/**
 * 原子核销一次性短效 Ticket（Redis GETDEL / 内存原子 pop，防重放），并核对 purpose / target / resourceId / ip
 * @param {string} rawTicket
 * @param {{
 *   expectedPurpose: 'sse' | 'ws' | 'http-download',
 *   expectedTarget?: string,
 *   expectedRouteKey?: string,
 *   expectedRoutePath?: string,
 *   isPathRegex?: boolean,
 *   reqPath?: string,
 *   expectedResourceId?: string | number | null,
 *   realIp?: string,
 *   verifyIp?: boolean
 * }} expectations
 * @returns {Promise<{
 *   userInfo: { id: number, uname: string, clientId: string, deviceId: string },
 *   ticketMeta: Readonly<{ purpose: string, target: string, resourceId: string | null, issuedAt: number, ip: string | null }>
 * }>}
 */
export async function consumeAuthTicket(rawTicket, expectations) {
    const ticket = typeof rawTicket === 'string' ? rawTicket.trim().toLowerCase() : '';
    if (!TICKET_HEX_PATTERN.test(ticket)) {
        throwTicketError('Invalid or expired ticket.', -401, 401);
    }

    let payload = null;
    const redisClient = globalThis.__redisClient;
    if (redisClient && typeof redisClient.getDel === 'function') {
        const res = await redisClient.getDel(`${TICKET_KEY_PREFIX}${ticket}`);
        if (res?.code === 0 && typeof res.data === 'string' && res.data) {
            try {
                payload = JSON.parse(res.data);
            } catch {
                payload = null;
            }
        }
    }

    // 兼容 Redis 未就绪/熔断降级或隔离单测模式：原子 pop 本地 Map
    if (!payload && memoryTickets.has(ticket)) {
        const entry = memoryTickets.get(ticket);
        memoryTickets.delete(ticket);
        if (entry && entry.expiresAt > Date.now()) {
            payload = entry.payload;
        }
    }

    if (!payload || typeof payload !== 'object' || Number(payload.expiresAt) <= Date.now()) {
        throwTicketError('Invalid or expired ticket.', -401, 401);
    }

    const uid = Number(payload.uid);
    if (!Number.isInteger(uid) || uid <= 0) {
        throwTicketError('Invalid or expired ticket.', -401, 401);
    }

    const {
        expectedPurpose,
        expectedTarget,
        expectedRouteKey,
        expectedRoutePath,
        isPathRegex = false,
        reqPath,
        expectedResourceId,
        realIp,
        verifyIp = true
    } = expectations || {};

    if (expectedPurpose && payload.purpose !== expectedPurpose) {
        throwTicketError('Forbidden: ticket purpose mismatch.', -403, 403);
    }

    if (expectedPurpose === AUTH_TICKET_PURPOSE.HTTP_DOWNLOAD) {
        const ticketTarget = normalizeHttpTarget(payload.target);
        const normRouteKey = expectedRouteKey ? normalizeHttpTarget(expectedRouteKey) : '';
        const normRoutePath = typeof expectedRoutePath === 'string' ? expectedRoutePath.trim() : '';
        const normReqPath = typeof reqPath === 'string' ? reqPath.trim() : '';
        const matched = (normRouteKey && ticketTarget === normRouteKey)
            || (normRoutePath && ticketTarget === normRoutePath)
            || (isPathRegex && normReqPath && ticketTarget === normReqPath);
        if (!matched) {
            throwTicketError('Forbidden: ticket target mismatch.', -403, 403);
        }
    } else if (expectedTarget && payload.target !== expectedTarget) {
        throwTicketError('Forbidden: ticket target mismatch.', -403, 403);
    }

    if (expectedResourceId !== undefined && expectedResourceId !== null && String(expectedResourceId).trim() !== '') {
        const expectedResStr = String(expectedResourceId).trim();
        const actualResStr = payload.resourceId !== undefined && payload.resourceId !== null
            ? String(payload.resourceId).trim()
            : '';
        if (!actualResStr || actualResStr !== expectedResStr) {
            throwTicketError('Forbidden: ticket resource mismatch.', -403, 403);
        }
    }

    if (verifyIp) {
        const expectedIp = normalizeTicketIp(payload.ip);
        const actualIp = normalizeTicketIp(realIp);
        if (expectedIp && actualIp && expectedIp !== actualIp) {
            globalThis.__log?.warn?.(`[AuthTicket] Client IP mismatch for uid=${uid}, purpose=${payload.purpose}, target=${payload.target}`);
            throwTicketError('Ticket client IP mismatch.', -401, 401);
        }
    }

    return {
        userInfo: {
            id: uid,
            uname: String(payload.uname || ''),
            clientId: String(payload.clientId || ''),
            deviceId: String(payload.deviceId || '')
        },
        ticketMeta: Object.freeze({
            purpose: payload.purpose,
            target: payload.target,
            resourceId: payload.resourceId ?? null,
            issuedAt: payload.issuedAt,
            ip: payload.ip || null
        })
    };
}

/**
 * 清空进程内兜底票据缓存（仅用于隔离单元测试）
 */
export function clearMemoryAuthTickets() {
    memoryTickets.clear();
}
