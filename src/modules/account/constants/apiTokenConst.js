import { MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';

/**
 * 个人访问令牌 (PAT) 常量与安全配额定义
 */

export const API_TOKEN_PREFIX = 'mbt_';

/**
 * 个人访问令牌权限范围枚举（按 `<domain>:<action>` 命名扩展）
 * @readonly
 * @enum {string}
 */
export const API_TOKEN_SCOPES = Object.freeze({
    TODO_READ: 'todo:read',
    TODO_WRITE: 'todo:write'
});

const MAGIC_BOOK_AND_MANAGE_CLIENTS = Object.freeze([
    ...MAGIC_BOOK_ALL_CLIENTS,
    NEED_AUTH_CLIENT.MANAGE
]);

/**
 * Scope 元数据注册表：统一声明领域分组、中文名称、说明、隐含前置 Scope 与允许签发的客户端白名单
 * @readonly
 * @type {ReadonlyArray<{
 *   scope: string,
 *   group: string,
 *   label: string,
 *   description: string,
 *   implies: ReadonlyArray<string>,
 *   allowedClients: ReadonlyArray<string>
 * }>}
 */
export const API_TOKEN_SCOPE_DEFINITIONS = Object.freeze([
    Object.freeze({
        scope: API_TOKEN_SCOPES.TODO_READ,
        group: 'magicBook',
        label: 'Todo 只读',
        description: '查看待办页签与待办事项列表',
        implies: Object.freeze([]),
        allowedClients: MAGIC_BOOK_AND_MANAGE_CLIENTS
    }),
    Object.freeze({
        scope: API_TOKEN_SCOPES.TODO_WRITE,
        group: 'magicBook',
        label: 'Todo 读写',
        description: '创建、修改、完成与删除待办事项及页签',
        implies: Object.freeze([API_TOKEN_SCOPES.TODO_READ]),
        allowedClients: MAGIC_BOOK_AND_MANAGE_CLIENTS
    })
]);

/** Scope -> 定义对象 快速索引 */
export const API_TOKEN_SCOPE_MAP = Object.freeze(
    Object.fromEntries(API_TOKEN_SCOPE_DEFINITIONS.map((def) => [def.scope, def]))
);

/** 允许签发的 Scope 白名单 */
export const ALLOWED_API_TOKEN_SCOPES = Object.freeze(
    API_TOKEN_SCOPE_DEFINITIONS.map((def) => def.scope)
);

/** 默认签发的 Scope（未显式传 scopes 时兜底使用） */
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
    VERIFY_CACHE_TTL_MS: 30 * 1000,     // 令牌校验短缓存 30s（吊销时立即失效）
    TOUCH_THROTTLE_MS: 5 * 60 * 1000    // last_used_time / ip 异步落库节流 5 分钟
});
