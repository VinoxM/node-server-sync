import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';

/**
 * 全站统一细粒度权限点枚举 (`<domain>:<action>` 或 `<domain>:<subDomain>:<action>`)
 * HTTP 路由、PAT Scope 与 MCP Tool 共享同一词表
 * @readonly
 * @enum {string}
 */
export const PERMISSION = Object.freeze({
    ALL: '*',

    // 个人数据：Magic Book Todo
    TODO_READ: 'todo:read',
    TODO_WRITE: 'todo:write',

    // 管理后台准入与用户角色管理
    MANAGE_ACCESS: 'manage:access',
    USER_READ: 'user:read',
    USER_MANAGE: 'user:manage',

    // 运维监控（供后台接口、领域告警通知路由及 ops MCP 使用）
    OPS_SCHEDULE_READ: 'ops:schedule:read',
    OPS_SCHEDULE_WRITE: 'ops:schedule:write',
    OPS_NOTIFICATION_READ: 'ops:notification:read',
    OPS_NOTIFICATION_SYSTEM: 'ops:notification:system',
    OPS_NOTIFICATION_MEDIA: 'ops:notification:media',
    OPS_NOTIFICATION_ANIME: 'ops:notification:anime',
    OPS_STORAGE_READ: 'ops:storage:read',
    OPS_STORAGE_WRITE: 'ops:storage:write',
    OPS_SYSTEM_READ: 'ops:system:read',
    OPS_SYSTEM_WRITE: 'ops:system:write',
    OPS_TAILSCALE_READ: 'ops:tailscale:read',
    OPS_TAILSCALE_WRITE: 'ops:tailscale:write',

    // 局域网设备管理
    ARP_READ: 'arp:read',
    ARP_WAKE: 'arp:wake',
    ARP_SHUTDOWN: 'arp:shutdown',

    // 内容域管理（按需逐步细化接入）
    ANIME_MANAGE: 'anime:manage',
    MEDIA_INSIDE: 'media:inside',
    MEDIA_INGEST: 'media:ingest',
    MEDIA_MANAGE: 'media:manage'
});

/**
 * 全站权限点元数据注册表
 * - `patIssuable: false` 表示仅允许交互式登录态执行，严禁签发为 PAT 委托给外部 Agent
 * - 全站 PAT 签发入口已统一收口至 `node-account`（路由层 `authAuthenticated([NEED_AUTH_CLIENT.ACCOUNT])`）
 * @readonly
 * @type {ReadonlyArray<{
 *   code: string,
 *   group: string,
 *   label: string,
 *   description: string,
 *   implies: ReadonlyArray<string>,
 *   patIssuable: boolean
 * }>}
 */
export const PERMISSION_DEFINITIONS = Object.freeze([
    Object.freeze({
        code: PERMISSION.TODO_READ,
        group: 'magicBook',
        label: 'Todo 只读',
        description: '查看个人待办页签与待办事项列表',
        implies: Object.freeze([]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.TODO_WRITE,
        group: 'magicBook',
        label: 'Todo 读写',
        description: '创建、修改、完成与删除个人待办事项及页签',
        implies: Object.freeze([PERMISSION.TODO_READ]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.MANAGE_ACCESS,
        group: 'manage',
        label: '管理后台准入',
        description: '登录 node-manage 管理后台并访问受控管理接口的基准权限',
        implies: Object.freeze([]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.USER_READ,
        group: 'manage',
        label: '用户与角色只读',
        description: '查看用户列表及系统角色与权限点元数据',
        implies: Object.freeze([PERMISSION.MANAGE_ACCESS]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.USER_MANAGE,
        group: 'manage',
        label: '用户角色管理',
        description: '为用户分配或调整角色并回收高权限会话（禁止通过 PAT 委托）',
        implies: Object.freeze([PERMISSION.USER_READ]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_SCHEDULE_READ,
        group: 'ops',
        label: '定时任务只读',
        description: '查看定时任务调度状态、耗时与执行快照',
        implies: Object.freeze([]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.OPS_SCHEDULE_WRITE,
        group: 'ops',
        label: '定时任务控制',
        description: '手动触发、暂停、恢复或重载定时任务',
        implies: Object.freeze([PERMISSION.OPS_SCHEDULE_READ]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.OPS_NOTIFICATION_SYSTEM,
        group: 'ops',
        label: '系统维护通知只读',
        description: '接收定时任务失败、系统配置变更、Clash 订阅流量与库洛签到等系统级通知',
        implies: Object.freeze([]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_NOTIFICATION_MEDIA,
        group: 'media',
        label: '媒体与录播通知只读',
        description: '接收媒体 MinIO 存储/下载异常、视频采集汇总与 B 站直播流录制通知',
        implies: Object.freeze([]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_NOTIFICATION_ANIME,
        group: 'anime',
        label: '番剧与 RSS 通知只读',
        description: '接收番剧 RSS 下载/解析/字幕异常告警、订阅扫描汇总与 Bangumi 封面同步通知',
        implies: Object.freeze([]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_NOTIFICATION_READ,
        group: 'ops',
        label: '全站运维通知只读',
        description: '汇总接收系统、媒体、番剧全部领域的通知与告警，并允许查询通知历史与签发只读告警 PAT',
        implies: Object.freeze([
            PERMISSION.OPS_NOTIFICATION_SYSTEM,
            PERMISSION.OPS_NOTIFICATION_MEDIA,
            PERMISSION.OPS_NOTIFICATION_ANIME
        ]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.OPS_STORAGE_READ,
        group: 'ops',
        label: '存储快照只读',
        description: '查询各 MinIO 客户端与存储桶容量统计快照',
        implies: Object.freeze([]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.OPS_STORAGE_WRITE,
        group: 'ops',
        label: '存储快照统计触发',
        description: '手动触发全库存储容量维度汇总统计',
        implies: Object.freeze([PERMISSION.OPS_STORAGE_READ]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.OPS_SYSTEM_READ,
        group: 'ops',
        label: '系统运维信息只读',
        description: '查看系统 SSH 执行器节点等基础运维只读信息',
        implies: Object.freeze([PERMISSION.MANAGE_ACCESS]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_SYSTEM_WRITE,
        group: 'ops',
        label: '系统运维配置控制',
        description: '热重载系统运维配置（如 ARP 目标列表等高危系统控制操作，禁止通过 PAT 委托）',
        implies: Object.freeze([PERMISSION.OPS_SYSTEM_READ]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_TAILSCALE_READ,
        group: 'ops',
        label: 'Tailscale 设备与巡检只读',
        description: '查看 SQLite 托管的 Tailscale 设备列表与受管标签机器只读巡检报告（不含密钥明文）',
        implies: Object.freeze([PERMISSION.MANAGE_ACCESS]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.OPS_TAILSCALE_WRITE,
        group: 'ops',
        label: 'Tailscale 密钥托管控制',
        description: '新增、更新、轮换与删除受管标签 Tailscale 设备密钥及手动触发对账同步（禁止通过 PAT 委托）',
        implies: Object.freeze([PERMISSION.OPS_TAILSCALE_READ]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.ARP_READ,
        group: 'arp',
        label: '局域网主机只读',
        description: '查看局域网受控主机列表与在线状态',
        implies: Object.freeze([]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.ARP_WAKE,
        group: 'arp',
        label: '局域网主机唤醒',
        description: '通过 Wake-on-LAN 唤醒受控局域网主机',
        implies: Object.freeze([PERMISSION.ARP_READ]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.ARP_SHUTDOWN,
        group: 'arp',
        label: '局域网主机关机',
        description: '远程关闭受控局域网主机（高危，禁止通过 PAT 委托）',
        implies: Object.freeze([PERMISSION.ARP_READ]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.ANIME_MANAGE,
        group: 'anime',
        label: '番剧与 RSS 管理',
        description: '管理番剧条目、RSS 订阅规则与异常剧集排查，并自动接收番剧领域告警通知',
        implies: Object.freeze([PERMISSION.MANAGE_ACCESS, PERMISSION.OPS_NOTIFICATION_ANIME]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.MEDIA_INSIDE,
        group: 'media',
        label: '私密媒体访问',
        description: '访问媒体库内部私密主题及对应分类资源',
        implies: Object.freeze([]),
        patIssuable: false
    }),
    Object.freeze({
        code: PERMISSION.MEDIA_INGEST,
        group: 'media',
        label: '媒体入库与过滤规则',
        description: '允许自动化脚本校验并创建视频入库任务，以及维护黑白名单过滤规则（不含删除与高危配置）',
        implies: Object.freeze([]),
        patIssuable: true
    }),
    Object.freeze({
        code: PERMISSION.MEDIA_MANAGE,
        group: 'media',
        label: '媒体库后台管理',
        description: '管理视频、分类、标签、播单、存储与下载任务，并自动接收媒体与录播领域告警通知',
        implies: Object.freeze([PERMISSION.MANAGE_ACCESS, PERMISSION.OPS_NOTIFICATION_MEDIA, PERMISSION.MEDIA_INGEST]),
        patIssuable: false
    })
]);

/** 权限码 -> 定义对象 快速索引 */
export const PERMISSION_MAP = Object.freeze(
    Object.fromEntries(PERMISSION_DEFINITIONS.map((def) => [def.code, def]))
);

/** 全部已注册的具体权限码列表（不含通配符 `*`） */
export const ALL_PERMISSION_CODES = Object.freeze(
    PERMISSION_DEFINITIONS.map((def) => def.code)
);

/**
 * 特权客户端登录及路由访问的基准权限约束
 * 未在此映射中声明的客户端（如 ANIME / MEDIA / MAGIC_BOOK_*）默认允许任意合法已登录用户
 */
export const CLIENT_REQUIRED_PERMISSIONS = Object.freeze({
    [NEED_AUTH_CLIENT.MANAGE]: Object.freeze([PERMISSION.MANAGE_ACCESS])
});
