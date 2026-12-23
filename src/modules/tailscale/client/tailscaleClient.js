import axios from 'axios';
import crypto from 'crypto';
import {
    TAILSCALE_DEFAULTS,
    TAILSCALE_ERROR_MSG,
    TAILSCALE_TAG_REGEX
} from '../constants/tailscaleConst.js';

/**
 * @typedef {Object} TailscaleRuntimeConfig
 * @property {boolean} enable
 * @property {string} apiBaseUrl
 * @property {string} tailnet
 * @property {string} managedTag
 * @property {string} keyDescriptionPrefix
 * @property {boolean} useProxy
 * @property {number} timeoutMs
 * @property {{ clientId: string, clientSecret: string }} oauth
 * @property {{ reusable: boolean, ephemeral: boolean, preauthorized: boolean, expirySeconds: number }} keyDefaults
 * @property {{ renewBeforeDays: number, oldKeyGraceHours: number }} rotation
 * @property {{ staleOfflineDays: number }} machineScan
 * @property {{ enable: boolean, dryRun: boolean, maxDeletePerRun: number, protectedHostnames: string[] }} machineCleanup
 */

/** @type {(config: import('axios').AxiosRequestConfig) => Promise<import('axios').AxiosResponse>} */
let httpRequester = (config) => axios.request(config);

/** @type {{ cacheKey: string, accessToken: string, expiresAtMs: number } | null} */
let cachedOAuthToken = null;

/** @type {Promise<string> | null} */
let tokenInFlightPromise = null;

/**
 * 仅用于隔离单元测试注入自定义 HTTP 请求器
 * @param {((config: import('axios').AxiosRequestConfig) => Promise<import('axios').AxiosResponse>) | null} fn
 */
export function setTailscaleHttpRequester(fn) {
    httpRequester = typeof fn === 'function' ? fn : (config) => axios.request(config);
    resetTailscaleClientState();
}

/**
 * 重置 OAuth Token 内存缓存与单飞状态（供测试或凭证热切换调用）
 */
export function resetTailscaleClientState() {
    cachedOAuthToken = null;
    tokenInFlightPromise = null;
}

/**
 * 读取并归一化当前 Tailscale 运行时配置
 * @returns {TailscaleRuntimeConfig}
 */
export function getTailscaleConfig() {
    const raw = __env.get('tailscale', {}) || {};
    const apiBaseUrl = String(raw.apiBaseUrl || TAILSCALE_DEFAULTS.API_BASE_URL).trim().replace(/\/+$/, '');
    const tailnet = String(raw.tailnet || TAILSCALE_DEFAULTS.TAILNET).trim() || TAILSCALE_DEFAULTS.TAILNET;
    const managedTag = String(raw.managedTag || TAILSCALE_DEFAULTS.MANAGED_TAG).trim();
    const rawPrefix = String(raw.keyDescriptionPrefix || TAILSCALE_DEFAULTS.KEY_DESCRIPTION_PREFIX).trim();
    const keyDescriptionPrefix = sanitizeTailscaleDescription(rawPrefix, 24) || TAILSCALE_DEFAULTS.KEY_DESCRIPTION_PREFIX;
    const timeoutMs = Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : TAILSCALE_DEFAULTS.TIMEOUT_MS;
    const useProxy = raw.useProxy !== undefined ? Boolean(raw.useProxy) : true;

    const oauthRaw = raw.oauth || {};
    const clientId = typeof oauthRaw.clientId === 'string' ? oauthRaw.clientId.trim() : '';
    const clientSecret = typeof oauthRaw.clientSecret === 'string' ? oauthRaw.clientSecret.trim() : '';

    const keyDefaultsRaw = raw.keyDefaults || {};
    const rawExpiry = Number(keyDefaultsRaw.expirySeconds);
    const expirySeconds = Number.isInteger(rawExpiry)
        && rawExpiry >= TAILSCALE_DEFAULTS.MIN_EXPIRY_SECONDS
        && rawExpiry <= TAILSCALE_DEFAULTS.MAX_EXPIRY_SECONDS
        ? rawExpiry
        : TAILSCALE_DEFAULTS.EXPIRY_SECONDS;

    const rotationRaw = raw.rotation || {};
    const rawRenewDays = Number(rotationRaw.renewBeforeDays);
    const renewBeforeDays = Number.isInteger(rawRenewDays) && rawRenewDays >= 1
        ? rawRenewDays
        : TAILSCALE_DEFAULTS.RENEW_BEFORE_DAYS;
    const rawGraceHours = Number(rotationRaw.oldKeyGraceHours);
    const oldKeyGraceHours = Number.isInteger(rawGraceHours) && rawGraceHours >= 0
        ? rawGraceHours
        : TAILSCALE_DEFAULTS.OLD_KEY_GRACE_HOURS;

    const machineScanRaw = raw.machineScan || {};
    const rawStaleDays = Number(machineScanRaw.staleOfflineDays);
    const staleOfflineDays = Number.isInteger(rawStaleDays) && rawStaleDays >= 1
        ? rawStaleDays
        : TAILSCALE_DEFAULTS.STALE_OFFLINE_DAYS;

    const machineCleanupRaw = raw.machineCleanup || {};
    const rawMaxDel = Number(machineCleanupRaw.maxDeletePerRun);
    const maxDeletePerRun = Number.isInteger(rawMaxDel) && rawMaxDel >= 1 && rawMaxDel <= 50
        ? rawMaxDel
        : TAILSCALE_DEFAULTS.MACHINE_CLEANUP_MAX_DELETE_PER_RUN;
    const protectedHostnames = Array.isArray(machineCleanupRaw.protectedHostnames)
        ? Array.from(new Set(machineCleanupRaw.protectedHostnames.map((h) => String(h || '').trim()).filter(Boolean)))
        : [];

    return {
        enable: Boolean(raw.enable),
        apiBaseUrl,
        tailnet,
        managedTag,
        keyDescriptionPrefix,
        useProxy,
        timeoutMs,
        oauth: { clientId, clientSecret },
        keyDefaults: {
            reusable: keyDefaultsRaw.reusable !== undefined ? Boolean(keyDefaultsRaw.reusable) : TAILSCALE_DEFAULTS.REUSABLE,
            ephemeral: keyDefaultsRaw.ephemeral !== undefined ? Boolean(keyDefaultsRaw.ephemeral) : TAILSCALE_DEFAULTS.EPHEMERAL,
            preauthorized: keyDefaultsRaw.preauthorized !== undefined ? Boolean(keyDefaultsRaw.preauthorized) : TAILSCALE_DEFAULTS.PREAUTHORIZED,
            expirySeconds
        },
        rotation: {
            renewBeforeDays,
            oldKeyGraceHours
        },
        machineScan: {
            staleOfflineDays
        },
        machineCleanup: {
            enable: machineCleanupRaw.enable !== undefined ? Boolean(machineCleanupRaw.enable) : TAILSCALE_DEFAULTS.MACHINE_CLEANUP_ENABLE,
            dryRun: machineCleanupRaw.dryRun !== undefined ? Boolean(machineCleanupRaw.dryRun) : TAILSCALE_DEFAULTS.MACHINE_CLEANUP_DRY_RUN,
            maxDeletePerRun,
            protectedHostnames
        }
    };
}

/**
 * 判断 Tailscale 模块是否已启用且 OAuth 凭证与受管标签配置完整
 * @param {TailscaleRuntimeConfig} [config]
 * @returns {boolean}
 */
export function isTailscaleConfigured(config = getTailscaleConfig()) {
    return Boolean(
        config.enable
        && config.oauth.clientId
        && config.oauth.clientSecret
        && TAILSCALE_TAG_REGEX.test(config.managedTag)
    );
}

/**
 * 断言 Tailscale 配置已启用并完整，否则抛出安全业务错误
 * @returns {TailscaleRuntimeConfig}
 */
export function assertTailscaleConfigured() {
    const config = getTailscaleConfig();
    if (!isTailscaleConfigured(config)) {
        __log.warn('[Tailscale Client] Tailscale integration is disabled or missing OAuth credentials/managedTag.');
        __throwMessage(TAILSCALE_ERROR_MSG.NOT_ENABLED, -1, 503);
    }
    return config;
}

/**
 * 构建 Axios 代理与超时通用请求项
 * @param {TailscaleRuntimeConfig} config
 * @returns {Pick<import('axios').AxiosRequestConfig, 'timeout' | 'proxy'>}
 */
function buildTransportOptions(config) {
    if (!config.useProxy) {
        return {
            timeout: config.timeoutMs,
            proxy: false
        };
    }
    const proxyConf = __env.get('axios.proxy', {
        host: '127.0.0.1',
        port: 7890,
        protocol: 'http'
    });
    return {
        timeout: config.timeoutMs,
        proxy: proxyConf || false
    };
}

/**
 * 生成当前 OAuth 凭证指纹（不包含明文），用于在配置热更新时自动失效旧 Token
 * @param {TailscaleRuntimeConfig} config
 * @returns {string}
 */
function buildCredentialCacheKey(config) {
    const secretHash = crypto.createHash('sha256').update(config.oauth.clientSecret).digest('hex').slice(0, 16);
    return `${config.apiBaseUrl}|${config.oauth.clientId}|${secretHash}`;
}

/**
 * 按 Tailscale API 规则归一化 key description（仅允许英文字母、数字、空格与连字符，上限 50 字符）
 * @param {string} rawText
 * @param {number} [maxLen=TAILSCALE_DEFAULTS.KEY_DESCRIPTION_MAX_LEN]
 * @returns {string}
 */
export function sanitizeTailscaleDescription(rawText, maxLen = TAILSCALE_DEFAULTS.KEY_DESCRIPTION_MAX_LEN) {
    const clean = String(rawText || '')
        .replace(/[^a-zA-Z0-9 -]/g, '-')
        .trim();
    return clean.slice(0, maxLen).trimEnd();
}

/**
 * 拼装符合 Tailscale API 字符集与长度上限的受管 Key 描述
 * @param {string} prefix
 * @param {string} device
 * @param {string} [customDescription]
 * @returns {string}
 */
export function buildSafeKeyDescription(prefix, device, customDescription) {
    if (typeof customDescription === 'string' && customDescription.trim()) {
        return sanitizeTailscaleDescription(customDescription);
    }
    const safePrefix = sanitizeTailscaleDescription(prefix, 24) || TAILSCALE_DEFAULTS.KEY_DESCRIPTION_PREFIX;
    const safeDevice = sanitizeTailscaleDescription(device, TAILSCALE_DEFAULTS.KEY_DESCRIPTION_MAX_LEN);
    return sanitizeTailscaleDescription(`${safePrefix}${safeDevice}`);
}

/**
 * 安全提取外部 HTTP 错误状态码与简短错误提示（绝不打印敏感凭证与完整响应体）
 * @param {any} err
 * @returns {{ status: number | null, upstreamMsg: string }}
 */
function extractHttpErrorInfo(err) {
    const status = err?.response?.status ?? err?.status;
    const rawMsg = err?.response?.data?.message;
    const upstreamMsg = typeof rawMsg === 'string'
        ? rawMsg.replace(/tskey-[a-z]+-[^\s"']+/gi, '[REDACTED]').slice(0, 200)
        : '';
    return {
        status: Number.isInteger(status) ? status : null,
        upstreamMsg
    };
}

function extractHttpStatus(err) {
    return extractHttpErrorInfo(err).status;
}

/**
 * 获取或刷新 OAuth Access Token（单飞防并发）
 * @param {TailscaleRuntimeConfig} config
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<string>}
 */
async function getOAuthAccessToken(config, forceRefresh = false) {
    const cacheKey = buildCredentialCacheKey(config);
    const now = Date.now();
    if (
        !forceRefresh
        && cachedOAuthToken
        && cachedOAuthToken.cacheKey === cacheKey
        && cachedOAuthToken.expiresAtMs - TAILSCALE_DEFAULTS.TOKEN_REFRESH_BUFFER_MS > now
    ) {
        return cachedOAuthToken.accessToken;
    }

    if (tokenInFlightPromise) {
        return tokenInFlightPromise;
    }

    tokenInFlightPromise = (async () => {
        try {
            const form = new URLSearchParams();
            form.set('grant_type', 'client_credentials');
            form.set('client_id', config.oauth.clientId);
            form.set('client_secret', config.oauth.clientSecret);

            const response = await httpRequester({
                method: 'POST',
                url: `${config.apiBaseUrl}/api/v2/oauth/token`,
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                data: form.toString(),
                ...buildTransportOptions(config)
            });

            const accessToken = typeof response?.data?.access_token === 'string'
                ? response.data.access_token.trim()
                : '';
            const expiresInSec = Number(response?.data?.expires_in) > 0
                ? Number(response.data.expires_in)
                : 3600;

            if (!accessToken) {
                __log.error('[Tailscale Client] OAuth token response missing access_token.');
                __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
            }

            cachedOAuthToken = {
                cacheKey,
                accessToken,
                expiresAtMs: Date.now() + expiresInSec * 1000
            };
            return accessToken;
        } catch (err) {
            if (err?.msg) throw err;
            const status = extractHttpStatus(err);
            __log.error(`[Tailscale Client] OAuth token exchange failed. status=${status ?? 'unknown'}`);
            __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
        } finally {
            tokenInFlightPromise = null;
        }
    })();

    return tokenInFlightPromise;
}

/**
 * 发送带 OAuth Bearer 鉴权的 Tailscale API v2 请求（401 自动刷新 Token 重试一次）
 * @param {TailscaleRuntimeConfig} config
 * @param {{ method: string, path: string, params?: Record<string, any>, data?: any }} reqOptions
 * @param {boolean} [retried=false]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
async function requestTailscaleApi(config, reqOptions, retried = false) {
    const token = await getOAuthAccessToken(config, retried);
    try {
        return await httpRequester({
            method: reqOptions.method,
            url: `${config.apiBaseUrl}${reqOptions.path}`,
            params: reqOptions.params,
            data: reqOptions.data,
            headers: {
                Authorization: `Bearer ${token}`,
                ...(reqOptions.data !== undefined ? { 'Content-Type': 'application/json' } : {})
            },
            ...buildTransportOptions(config)
        });
    } catch (err) {
        const status = extractHttpStatus(err);
        if (status === 401 && !retried) {
            cachedOAuthToken = null;
            return requestTailscaleApi(config, reqOptions, true);
        }
        throw err;
    }
}

/**
 * 提取 Auth-Key 对象中的 ACL tags 列表
 * @param {any} keyObj
 * @returns {string[] | null} 返回 null 表示该对象未携带 capabilities（需补查详情）
 */
function extractKeyTags(keyObj) {
    if (!keyObj || typeof keyObj !== 'object') return [];
    if (!keyObj.capabilities || typeof keyObj.capabilities !== 'object') {
        return null;
    }
    const tags = keyObj.capabilities?.devices?.create?.tags;
    return Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [];
}

/**
 * 内部辅助：按 keyId 查询远端原始 key 详情（404 返回 null）
 * @param {TailscaleRuntimeConfig} config
 * @param {string} keyId
 * @returns {Promise<any | null>}
 */
async function fetchKeyDetailRaw(config, keyId) {
    const encodedTailnet = encodeURIComponent(config.tailnet);
    const encodedKeyId = encodeURIComponent(keyId);
    try {
        const res = await requestTailscaleApi(config, {
            method: 'GET',
            path: `/api/v2/tailnet/${encodedTailnet}/keys/${encodedKeyId}`
        });
        return res?.data || null;
    } catch (err) {
        if (extractHttpStatus(err) === 404) {
            return null;
        }
        const status = extractHttpStatus(err);
        __log.error(`[Tailscale Client] Fetch key[${keyId}] detail failed. status=${status ?? 'unknown'}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }
}

/**
 * 创建严格绑定受管 Tag (`tailscale.managedTag`) 的 Tailscale Auth-Key
 * @param {{
 *   device: string,
 *   tags?: string[],
 *   reusable?: boolean,
 *   ephemeral?: boolean,
 *   preauthorized?: boolean,
 *   expirySeconds?: number,
 *   description?: string
 * }} options
 * @returns {Promise<{
 *   id: string,
 *   key: string,
 *   description: string,
 *   created: string | null,
 *   expires: string | null,
 *   tags: string[]
 * }>}
 */
export async function createAuthKey(options) {
    const config = assertTailscaleConfigured();
    const requestedTags = Array.isArray(options?.tags) && options.tags.length > 0
        ? options.tags.map((t) => String(t).trim())
        : [config.managedTag];

    // 严格单 Tag 边界：仅允许签发受管 Tag
    if (requestedTags.length !== 1 || requestedTags[0] !== config.managedTag) {
        __log.warn(`[Tailscale Client] Rejected createAuthKey with non-managed tags.`);
        __throwMessage(TAILSCALE_ERROR_MSG.UNMANAGED_TAG, -1, 400);
    }

    const reusable = options?.reusable !== undefined ? Boolean(options.reusable) : config.keyDefaults.reusable;
    const ephemeral = options?.ephemeral !== undefined ? Boolean(options.ephemeral) : config.keyDefaults.ephemeral;
    const preauthorized = options?.preauthorized !== undefined ? Boolean(options.preauthorized) : config.keyDefaults.preauthorized;
    const expirySeconds = Number.isInteger(Number(options?.expirySeconds))
        ? Number(options.expirySeconds)
        : config.keyDefaults.expirySeconds;

    if (
        expirySeconds < TAILSCALE_DEFAULTS.MIN_EXPIRY_SECONDS
        || expirySeconds > TAILSCALE_DEFAULTS.MAX_EXPIRY_SECONDS
    ) {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }

    const description = buildSafeKeyDescription(config.keyDescriptionPrefix, options?.device, options?.description);

    const encodedTailnet = encodeURIComponent(config.tailnet);
    try {
        const res = await requestTailscaleApi(config, {
            method: 'POST',
            path: `/api/v2/tailnet/${encodedTailnet}/keys`,
            data: {
                capabilities: {
                    devices: {
                        create: {
                            reusable,
                            ephemeral,
                            preauthorized,
                            tags: [config.managedTag]
                        }
                    }
                },
                expirySeconds,
                description
            }
        });

        const payload = res?.data || {};
        const id = typeof payload.id === 'string' ? payload.id.trim() : '';
        const key = typeof payload.key === 'string' ? payload.key.trim() : '';
        if (!id || !key) {
            __log.error('[Tailscale Client] Create auth-key response missing id or key.');
            __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
        }

        return {
            id,
            key,
            description: payload.description || description,
            created: payload.created || null,
            expires: payload.expires || null,
            tags: [config.managedTag]
        };
    } catch (err) {
        if (err?.msg) throw err;
        const { status, upstreamMsg } = extractHttpErrorInfo(err);
        __log.error(`[Tailscale Client] Create auth-key for device[${options?.device}] failed. status=${status ?? 'unknown'}${upstreamMsg ? `, message=${upstreamMsg}` : ''}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }
}

/**
 * 列举并过滤仅属于受管 Tag (`tailscale.managedTag`) 的远端 Auth-Key 列表
 * @param {{ all?: boolean }} [options={}]
 * @returns {Promise<Array<{
 *   id: string,
 *   description: string,
 *   created: string | null,
 *   expires: string | null,
 *   revoked: string | null,
 *   invalid: boolean,
 *   tags: string[],
 *   reusable: boolean,
 *   ephemeral: boolean,
 *   preauthorized: boolean
 * }>>}
 */
export async function listManagedAuthKeys(options = {}) {
    const config = assertTailscaleConfigured();
    const encodedTailnet = encodeURIComponent(config.tailnet);
    const all = options?.all !== undefined ? Boolean(options.all) : true;

    let rawKeys = [];
    try {
        const res = await requestTailscaleApi(config, {
            method: 'GET',
            path: `/api/v2/tailnet/${encodedTailnet}/keys`,
            params: { all: all ? 'true' : 'false' }
        });
        rawKeys = Array.isArray(res?.data?.keys) ? res.data.keys : [];
    } catch (err) {
        if (err?.msg) throw err;
        const status = extractHttpStatus(err);
        __log.error(`[Tailscale Client] List auth-keys failed. status=${status ?? 'unknown'}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }

    const managedKeys = [];
    for (const item of rawKeys) {
        if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
        let detail = item;
        let tags = extractKeyTags(item);
        // 若列表响应未返回 capabilities，自动补查单条详情后再按 tag 过滤
        if (tags === null) {
            detail = await fetchKeyDetailRaw(config, item.id.trim());
            if (!detail) continue;
            tags = extractKeyTags(detail) || [];
        }
        if (!tags.includes(config.managedTag)) {
            continue;
        }
        const createCap = detail.capabilities?.devices?.create || {};
        managedKeys.push({
            id: detail.id,
            description: typeof detail.description === 'string' ? detail.description : '',
            created: detail.created || null,
            expires: detail.expires || null,
            revoked: detail.revoked || null,
            invalid: Boolean(detail.invalid),
            tags,
            reusable: Boolean(createCap.reusable),
            ephemeral: Boolean(createCap.ephemeral),
            preauthorized: Boolean(createCap.preauthorized)
        });
    }
    return managedKeys;
}

/**
 * 查询单条受管 Tag 下的 Auth-Key 详情（非受管 Tag 或不存在返回 null）
 * @param {string} keyId
 * @returns {Promise<any | null>}
 */
export async function getManagedAuthKey(keyId) {
    const config = assertTailscaleConfigured();
    const normalizedId = typeof keyId === 'string' ? keyId.trim() : '';
    if (!normalizedId) return null;
    const detail = await fetchKeyDetailRaw(config, normalizedId);
    if (!detail) return null;
    const tags = extractKeyTags(detail) || [];
    if (!tags.includes(config.managedTag)) {
        return null;
    }
    return detail;
}

/**
 * 吊销远端受管 Tag 下的 Auth-Key（双重边界校验：必须属于 managedTag 且命中托管前缀或本地已纳管）
 * @param {string} keyId
 * @param {{ allowTrackedWithoutPrefix?: boolean }} [options={}]
 * @returns {Promise<{ deleted: boolean, alreadyGone: boolean }>}
 */
export async function deleteManagedAuthKey(keyId, options = {}) {
    const config = assertTailscaleConfigured();
    const normalizedId = typeof keyId === 'string' ? keyId.trim() : '';
    if (!normalizedId) {
        return { deleted: false, alreadyGone: true };
    }

    const detail = await fetchKeyDetailRaw(config, normalizedId);
    if (!detail) {
        return { deleted: false, alreadyGone: true };
    }

    const tags = extractKeyTags(detail) || [];
    if (!tags.includes(config.managedTag)) {
        __log.warn(`[Tailscale Client] Refused to delete key[${normalizedId}] outside managedTag[${config.managedTag}].`);
        __throwMessage(TAILSCALE_ERROR_MSG.UNMANAGED_TAG, -1, 403);
    }

    const desc = typeof detail.description === 'string' ? detail.description : '';
    const hasManagedPrefix = desc.startsWith(config.keyDescriptionPrefix);
    if (!hasManagedPrefix && !options.allowTrackedWithoutPrefix) {
        __log.warn(`[Tailscale Client] Refused to delete unmanaged key[${normalizedId}] without description prefix.`);
        __throwMessage(TAILSCALE_ERROR_MSG.UNMANAGED_TAG, -1, 403);
    }

    const encodedTailnet = encodeURIComponent(config.tailnet);
    const encodedKeyId = encodeURIComponent(normalizedId);
    try {
        await requestTailscaleApi(config, {
            method: 'DELETE',
            path: `/api/v2/tailnet/${encodedTailnet}/keys/${encodedKeyId}`
        });
        return { deleted: true, alreadyGone: false };
    } catch (err) {
        if (extractHttpStatus(err) === 404) {
            return { deleted: false, alreadyGone: true };
        }
        if (err?.msg) throw err;
        const status = extractHttpStatus(err);
        __log.error(`[Tailscale Client] Delete auth-key[${normalizedId}] failed. status=${status ?? 'unknown'}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }
}

/**
 * 只读拉取并过滤仅属于受管 Tag (`tailscale.managedTag`) 的机器列表
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listManagedDevices() {
    const config = assertTailscaleConfigured();
    const encodedTailnet = encodeURIComponent(config.tailnet);
    try {
        const res = await requestTailscaleApi(config, {
            method: 'GET',
            path: `/api/v2/tailnet/${encodedTailnet}/devices`,
            params: { fields: 'all' }
        });
        const devices = Array.isArray(res?.data?.devices) ? res.data.devices : [];
        return devices.filter((device) => Array.isArray(device?.tags) && device.tags.includes(config.managedTag));
    } catch (err) {
        if (err?.msg) throw err;
        const status = extractHttpStatus(err);
        __log.error(`[Tailscale Client] List managed devices failed. status=${status ?? 'unknown'}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }
}

/**
 * 删除受管 Tag (`tailscale.managedTag`) 下的远端机器
 * 删除前强制调用单机详情校验目标机器必须携带 managedTag，杜绝误删非受管或个人设备
 * @param {string} nodeId
 * @returns {Promise<{ deleted: boolean, alreadyGone: boolean }>}
 */
export async function deleteManagedDevice(nodeId) {
    const config = assertTailscaleConfigured();
    const normalizedId = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!normalizedId) {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }

    const encodedId = encodeURIComponent(normalizedId);
    let deviceDetail = null;
    try {
        const detailRes = await requestTailscaleApi(config, {
            method: 'GET',
            path: `/api/v2/device/${encodedId}`
        });
        deviceDetail = detailRes?.data || null;
    } catch (err) {
        if (extractHttpStatus(err) === 404) {
            return { deleted: false, alreadyGone: true };
        }
        const { status, upstreamMsg } = extractHttpErrorInfo(err);
        __log.error(`[Tailscale Client] Inspect device[${normalizedId}] before delete failed. status=${status ?? 'unknown'}${upstreamMsg ? `, message=${upstreamMsg}` : ''}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }

    const tags = Array.isArray(deviceDetail?.tags) ? deviceDetail.tags.map((t) => String(t).trim()) : [];
    if (!tags.includes(config.managedTag)) {
        __log.warn(`[Tailscale Client] Refused to delete device[${normalizedId}] outside managedTag[${config.managedTag}].`);
        __throwMessage(TAILSCALE_ERROR_MSG.UNMANAGED_TAG, -1, 403);
    }

    try {
        await requestTailscaleApi(config, {
            method: 'DELETE',
            path: `/api/v2/device/${encodedId}`
        });
        return { deleted: true, alreadyGone: false };
    } catch (err) {
        if (extractHttpStatus(err) === 404) {
            return { deleted: false, alreadyGone: true };
        }
        if (err?.msg) throw err;
        const { status, upstreamMsg } = extractHttpErrorInfo(err);
        __log.error(`[Tailscale Client] Delete managed device[${normalizedId}] failed. status=${status ?? 'unknown'}${upstreamMsg ? `, message=${upstreamMsg}` : ''}`);
        __throwMessage(TAILSCALE_ERROR_MSG.API_REQUEST_FAILED, -1, 502);
    }
}
