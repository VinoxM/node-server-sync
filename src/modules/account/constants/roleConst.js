import { PERMISSION } from './permissionConst.js';

/**
 * 预置用户角色枚举（角色为代码声明的权限集合，用户可绑定一个或多个角色）
 * @readonly
 * @enum {string}
 */
export const USER_ROLE = Object.freeze({
    ADMIN: 'admin',
    USER: 'user',
    MEDIA_INSIDE: 'media_inside',
    ANIME_MANAGER: 'anime_manager',
    MEDIA_MANAGER: 'media_manager',
    OPS_VIEWER: 'ops_viewer',
    NOTIFICATION_SUBSCRIBER: 'notification_subscriber'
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
    }),
    Object.freeze({
        role: USER_ROLE.MEDIA_INSIDE,
        label: '私密媒体成员',
        description: '拥有媒体库内部私密主题及对应分类资源的访问权限，可与普通用户角色叠加分配。',
        capabilities: Object.freeze([
            '访问媒体库内部私密主题下的视频、分类、标签与播单资源',
            '记录个人在私密媒体主题下的收藏与观看进度'
        ]),
        permissions: Object.freeze([
            PERMISSION.MEDIA_INSIDE
        ]),
        assignable: true,
        isDefault: false,
        order: 3
    }),
    Object.freeze({
        role: USER_ROLE.ANIME_MANAGER,
        label: '番剧管理员',
        description: '负责管理番剧条目、RSS 订阅规则、字幕/剧集匹配规则与字体配置，并自动接收番剧领域告警通知。',
        capabilities: Object.freeze([
            '登录 node-manage 并访问番剧管理与首页 RSS 异常状态卡片',
            '维护番剧条目、RSS 订阅匹配规则、字幕任务与字体列表',
            '实时接收番剧 RSS 下载/解析/字幕异常与封面同步通知'
        ]),
        permissions: Object.freeze([
            PERMISSION.ANIME_MANAGE
        ]),
        assignable: true,
        isDefault: false,
        order: 4
    }),
    Object.freeze({
        role: USER_ROLE.MEDIA_MANAGER,
        label: '媒体库管理员',
        description: '负责管理媒体库普通资源与 Bilive 录播任务，自动接收媒体与录播领域通知（不包含私密媒体权限，可按需与私密媒体成员角色叠加）。',
        capabilities: Object.freeze([
            '登录 node-manage 管理视频、播单、分类、作者、策略与媒体选项',
            '管理 Bilive 直播间、录播文件与流同步记录，查看首页直播状态卡片',
            '实时接收媒体采集、MinIO 存储异常与 B 站直播流录制通知'
        ]),
        permissions: Object.freeze([
            PERMISSION.MEDIA_MANAGE
        ]),
        assignable: true,
        isDefault: false,
        order: 5
    }),
    Object.freeze({
        role: USER_ROLE.OPS_VIEWER,
        label: '运维只读',
        description: '可查看系统定时任务、SSH 执行器日志流、全站告警通知、存储快照与局域网主机状态，不包含任何控制或修改操作。',
        capabilities: Object.freeze([
            '登录 node-manage 查看定时任务运行状态、SSH 执行器实时日志流与局域网主机监控卡片',
            '查询全站系统/媒体/番剧通知告警与存储容量快照，支持签发只读类运维 PAT 令牌'
        ]),
        permissions: Object.freeze([
            PERMISSION.MANAGE_ACCESS,
            PERMISSION.OPS_SCHEDULE_READ,
            PERMISSION.OPS_NOTIFICATION_READ,
            PERMISSION.OPS_STORAGE_READ,
            PERMISSION.OPS_SYSTEM_READ,
            PERMISSION.OPS_TAILSCALE_READ,
            PERMISSION.ARP_READ
        ]),
        assignable: true,
        isDefault: false,
        order: 6
    }),
    Object.freeze({
        role: USER_ROLE.NOTIFICATION_SUBSCRIBER,
        label: '运维通知订阅者',
        description: '可订阅接收全站系统维护、定时任务、媒体与番剧领域的实时告警与通知（不含管理后台登录与任何写权限，适合叠加至日常账号）。',
        capabilities: Object.freeze([
            '在桌面端实时接收系统运维、定时任务、媒体/录播与番剧领域全部通知',
            '支持在账号中心签发只读通知查询 PAT，不授予 node-manage 登录或任何写操作权限'
        ]),
        permissions: Object.freeze([
            PERMISSION.OPS_NOTIFICATION_READ
        ]),
        assignable: true,
        isDefault: false,
        order: 7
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
