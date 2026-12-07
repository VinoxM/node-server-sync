/**
 * 个人访问令牌 (PAT) 常量与安全配额定义
 */

export const API_TOKEN_PREFIX = 'mbt_';

/**
 * 个人访问令牌权限范围枚举
 * @readonly
 * @enum {string}
 */
export const API_TOKEN_SCOPES = Object.freeze({
    TODO_READ: 'todo:read',
    TODO_WRITE: 'todo:write'
});

/** 允许签发的 Scope 白名单 */
export const ALLOWED_API_TOKEN_SCOPES = Object.freeze([
    API_TOKEN_SCOPES.TODO_READ,
    API_TOKEN_SCOPES.TODO_WRITE
]);

/** 配额与缓存策略常量 */
export const API_TOKEN_CONFIG = Object.freeze({
    MAX_ACTIVE_TOKENS_PER_USER: 10,     // 单用户最多同时有效令牌数
    MAX_NAME_LENGTH: 64,                // 备注名长度上限
    MIN_EXPIRE_DAYS: 1,                 // 最短有效期（天）
    MAX_EXPIRE_DAYS: 3650,              // 最长有效期（天）
    VERIFY_CACHE_TTL_MS: 30 * 1000,     // 令牌校验短缓存 30s（吊销时立即失效）
    TOUCH_THROTTLE_MS: 5 * 60 * 1000    // last_used_time / ip 异步落库节流 5 分钟
});
