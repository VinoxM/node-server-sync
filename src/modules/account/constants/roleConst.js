import { PERMISSION } from './permissionConst.js';

/**
 * 预置用户角色枚举（角色为代码声明的权限集合，用户可绑定一个或多个角色）
 * @readonly
 * @enum {string}
 */
export const USER_ROLE = Object.freeze({
    ADMIN: 'admin',
    USER: 'user'
});

/**
 * 角色元数据注册表（含描述与能力说明，供 node-manage 动态渲染用户角色管理页）
 * @readonly
 * @type {ReadonlyArray<{
 *   role: string,
 *   label: string,
 *   description: string,
 *   capabilities: ReadonlyArray<string>,
 *   permissions: ReadonlyArray<string>,
 *   assignable: boolean,
 *   isDefault: boolean,
 *   order: number
 * }>}
 */
export const USER_ROLE_DEFINITIONS = Object.freeze([
    Object.freeze({
        role: USER_ROLE.ADMIN,
        label: '系统管理员',
        description: '拥有系统全部后台管理、运维调度、用户角色分配与全领域访问权限。',
        capabilities: Object.freeze([
            '登录 node-manage 管理后台并操作全部运维、内容与存储管理接口',
            '查看用户列表并为用户分配或调整角色',
            '签发与使用运维类 PAT 令牌及对应高权限 MCP 服务'
        ]),
        permissions: Object.freeze([PERMISSION.ALL]),
        assignable: true,
        isDefault: false,
        order: 1
    }),
    Object.freeze({
        role: USER_ROLE.USER,
        label: '普通用户',
        description: '默认注册角色，可使用按个人账号隔离的日常功能。',
        capabilities: Object.freeze([
            '读写个人 Magic Book Todo、同步配置与密码金库数据',
            '使用个人番剧/媒体收藏与播放进度记录',
            '签发与使用个人 Todo 类 PAT 令牌及 MCP 服务'
        ]),
        permissions: Object.freeze([
            PERMISSION.TODO_READ,
            PERMISSION.TODO_WRITE
        ]),
        assignable: true,
        isDefault: true,
        order: 2
    })
]);

/** 合法角色白名单 */
export const VALID_USER_ROLES = Object.freeze(USER_ROLE_DEFINITIONS.map((def) => def.role));

/** 角色名 -> 定义对象 快速索引 */
export const USER_ROLE_MAP = Object.freeze(
    Object.fromEntries(USER_ROLE_DEFINITIONS.map((def) => [def.role, def]))
);

/** 默认兜底角色列表 */
export const DEFAULT_USER_ROLES = Object.freeze([USER_ROLE.USER]);

/**
 * 归一化单个角色字符串（非法或空值返回 null）
 * @param {any} rawRole
 * @returns {string|null}
 */
export function normalizeUserRole(rawRole) {
    const clean = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
    return VALID_USER_ROLES.includes(clean) ? clean : null;
}
