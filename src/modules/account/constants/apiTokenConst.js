import { PERMISSION, PERMISSION_DEFINITIONS } from './permissionConst.js';

/**
 * 个人访问令牌 (PAT) 常量与安全配额定义
 * Scope 元数据直接从全站统一权限注册表 (permissionConst.js) 中筛选 `patIssuable === true` 项投影生成，
 * 确保 HTTP 路由权限、用户角色权限与 PAT/MCP Scope 同源一致。
 */

export const API_TOKEN_PREFIX = 'mbt_';

/**
 * 个人访问令牌权限范围枚举（兼容既有引用，扩展新 PAT Scope 请在 permissionConst.js 中声明 patIssuable: true）
 * @readonly
 * @enum {string}
 */
export const API_TOKEN_SCOPES = Object.freeze({
    TODO_READ: PERMISSION.TODO_READ,
    TODO_WRITE: PERMISSION.TODO_WRITE,
    OPS_SCHEDULE_READ: PERMISSION.OPS_SCHEDULE_READ,
    OPS_SCHEDULE_WRITE: PERMISSION.OPS_SCHEDULE_WRITE,
    OPS_NOTIFICATION_READ: PERMISSION.OPS_NOTIFICATION_READ,
    OPS_STORAGE_READ: PERMISSION.OPS_STORAGE_READ,
    OPS_STORAGE_WRITE: PERMISSION.OPS_STORAGE_WRITE,
    ARP_READ: PERMISSION.ARP_READ,
    ARP_WAKE: PERMISSION.ARP_WAKE
});

/**
 * 允许作为 PAT 签发的 Scope 元数据注册表（投影自 PERMISSION_DEFINITIONS）
 * @readonly
 */
export const API_TOKEN_SCOPE_DEFINITIONS = Object.freeze(
    PERMISSION_DEFINITIONS
        .filter((def) => def.patIssuable)
        .map((def) => Object.freeze({
            scope: def.code,
            group: def.group,
            label: def.label,
            description: def.description,
            implies: def.implies,
            allowedClients: def.patAllowedClients
        }))
);

/** Scope -> 定义对象 快速索引 */
export const API_TOKEN_SCOPE_MAP = Object.freeze(
    Object.fromEntries(API_TOKEN_SCOPE_DEFINITIONS.map((def) => [def.scope, def]))
);

/** 允许签发的 Scope 白名单 */
export const ALLOWED_API_TOKEN_SCOPES = Object.freeze(
    API_TOKEN_SCOPE_DEFINITIONS.map((def) => def.scope)
);

/** 默认签发的 Scope（未显式传 scopes 时兜底使用，保持既有 Todo 令牌体验不变） */
export const DEFAULT_API_TOKEN_SCOPES = Object.freeze([
    API_TOKEN_SCOPES.TODO_READ,
    API_TOKEN_SCOPES.TODO_WRITE
]);

/** 配额与缓存策略常量 */
export const API_TOKEN_CONFIG = Object.freeze({
    MAX_ACTIVE_TOKENS_PER_USER: 10,     // 单用户最多同时有效令牌数
    MAX_NAME_LENGTH: 64,                // 备注名长度上限
    MIN_EXPIRE_DAYS: 1,                 // 最短有效期（天）
    MAX_EXPIRE_DAYS: 3650,              // 最长有效期（天）
    VERIFY_CACHE_TTL_MS: 30 * 1000,     // 令牌校验短缓存 30s（吊销/降权时立即失效）
    TOUCH_THROTTLE_MS: 5 * 60 * 1000    // last_used_time / ip 异步落库节流 5 分钟
});
