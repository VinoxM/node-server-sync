/**
 * Tailscale 模块常量、状态枚举与安全校验规则
 */

export const TAILSCALE_DB_NAME = 'tailscale';

/** 受管设备记录状态枚举 */
export const TAILSCALE_DEVICE_KEY_STATUS = Object.freeze({
    /** 密钥有效可用 */
    ACTIVE: 'active',
    /** 远端密钥已失效或被吊销，等待重新签发 */
    INVALID: 'invalid',
    /** 设备已手动禁用 */
    DISABLED: 'disabled'
});

/** 默认配置回退值 */
export const TAILSCALE_DEFAULTS = Object.freeze({
    API_BASE_URL: 'https://api.tailscale.com',
    TAILNET: '-',
    MANAGED_TAG: 'tag:mihomo-client',
    KEY_DESCRIPTION_PREFIX: 'ns-mihomo-',
    KEY_DESCRIPTION_MAX_LEN: 50,
    TIMEOUT_MS: 10000,
    REUSABLE: true,
    EPHEMERAL: true,
    PREAUTHORIZED: true,
    EXPIRY_SECONDS: 7776000,
    MIN_EXPIRY_SECONDS: 3600,
    MAX_EXPIRY_SECONDS: 7776000,
    RENEW_BEFORE_DAYS: 7,
    OLD_KEY_GRACE_HOURS: 24,
    STALE_OFFLINE_DAYS: 14,
    TOKEN_REFRESH_BUFFER_MS: 5 * 60 * 1000
});

/** 逻辑设备名合法性正则 */
export const TAILSCALE_DEVICE_NAME_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;

/** ACL Tag 合法性正则 */
export const TAILSCALE_TAG_REGEX = /^tag:[a-zA-Z0-9._-]+$/;

/** 主机名合法性正则（不允许空白与控制字符，最长 100 字符） */
export const TAILSCALE_HOSTNAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

/** 禁止作为逻辑设备名的原型链保留键 */
export const FORBIDDEN_DEVICE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 对外安全错误提示文案（不透传原始运行时堆栈或外部响应细节） */
export const TAILSCALE_ERROR_MSG = Object.freeze({
    NOT_ENABLED: 'Tailscale integration is disabled or not configured.',
    INVALID_DEVICE: 'Invalid tailscale device.',
    DEVICE_ALREADY_EXISTS: 'Tailscale device already exists.',
    DEVICE_NOT_FOUND: 'Tailscale device not found.',
    INVALID_PARAMS: 'Invalid tailscale parameters.',
    UNMANAGED_TAG: 'Operation rejected: target resource is outside managed tag scope.',
    API_REQUEST_FAILED: 'Tailscale API request failed.',
    KEY_CRYPTO_FAILED: 'Tailscale auth-key encryption or decryption failed.',
    DELETE_MACHINE_DISABLED: 'Tailscale machine deletion is disabled (scan-only mode).'
});
