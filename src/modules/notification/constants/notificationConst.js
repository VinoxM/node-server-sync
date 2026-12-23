import { PERMISSION } from '#modules/account/constants/permissionConst.js';

/**
 * 通知中心频道、级别与业务事件单一事实源常量表
 */

/** 通知频道常量 */
export const NOTIFICATION_CHANNEL = Object.freeze({
    DEFAULT: '__default_channel',
    NOTIFICATION: 'notification',
    RSS_SUBSCRIPTION: 'rssSubscription'
});

/** 通知受众路由类型枚举 */
export const NOTIFICATION_SCOPE_TYPE = Object.freeze({
    PERMISSION: 'permission',
    USER: 'user',
    BROADCAST: 'broadcast'
});

/** 默认通知受众（未归类或通用系统消息默认归口 ops:notification:system，由 ops:notification:read 自动蕴含） */
export const DEFAULT_NOTIFICATION_SCOPE = Object.freeze({
    TYPE: NOTIFICATION_SCOPE_TYPE.PERMISSION,
    VALUE: PERMISSION.OPS_NOTIFICATION_SYSTEM
});

/** 通知严重级别枚举 */
export const NOTIFICATION_LEVEL = Object.freeze({
    INFO: 'info',
    SUCCESS: 'success',
    WARN: 'warn',
    ERROR: 'error'
});

/** 合法通知级别集合 */
export const VALID_NOTIFICATION_LEVELS = Object.freeze(Object.values(NOTIFICATION_LEVEL));

/**
 * 统一收敛的领域通知事件枚举（遵循领域收敛原则：主 event + extra.action）
 * @readonly
 * @enum {string}
 */
export const NOTIFICATION_EVENT = Object.freeze({
    MESSAGE: 'message',
    BILIVE_STREAM: 'bilive-stream',
    MEDIA_CRAWL: 'media-crawl',
    MEDIA_MINIO: 'media-minio',
    ANIME_RSS_TASK: 'anime-rss-task',
    ANIME_RSS_SUBSCRIBE: 'anime-rss-subscribe',
    BANGUMI_IMAGE: 'bangumi-image',
    CLASH_SUBSCRIBE: 'clash-subscribe',
    TAILSCALE: 'tailscale',
    KURO_GAME_SIGN: 'kuro-game-sign',
    SYSTEM_CONFIG: 'system-config',
    SCHEDULE_JOB: 'schedule-job'
});

/** 合法事件白名单 */
export const VALID_NOTIFICATION_EVENTS = Object.freeze(Object.values(NOTIFICATION_EVENT));

/**
 * 领域事件 -> 默认受众权限映射表
 * - 媒体与录播事件 -> ops:notification:media（由 media:manage 与 ops:notification:read 自动蕴含）
 * - 番剧与 RSS 事件 -> ops:notification:anime（由 anime:manage 与 ops:notification:read 自动蕴含；个人追番仍走 user 维度）
 * - 系统运维、配置、Clash 与签到事件 -> ops:notification:system（由 ops:notification:read 自动蕴含）
 */
export const NOTIFICATION_EVENT_DEFAULT_SCOPE = Object.freeze({
    [NOTIFICATION_EVENT.SCHEDULE_JOB]: PERMISSION.OPS_NOTIFICATION_SYSTEM,
    [NOTIFICATION_EVENT.SYSTEM_CONFIG]: PERMISSION.OPS_NOTIFICATION_SYSTEM,
    [NOTIFICATION_EVENT.CLASH_SUBSCRIBE]: PERMISSION.OPS_NOTIFICATION_SYSTEM,
    [NOTIFICATION_EVENT.TAILSCALE]: PERMISSION.OPS_NOTIFICATION_SYSTEM,
    [NOTIFICATION_EVENT.KURO_GAME_SIGN]: PERMISSION.OPS_NOTIFICATION_SYSTEM,
    [NOTIFICATION_EVENT.MESSAGE]: PERMISSION.OPS_NOTIFICATION_SYSTEM,
    [NOTIFICATION_EVENT.MEDIA_MINIO]: PERMISSION.OPS_NOTIFICATION_MEDIA,
    [NOTIFICATION_EVENT.MEDIA_CRAWL]: PERMISSION.OPS_NOTIFICATION_MEDIA,
    [NOTIFICATION_EVENT.BILIVE_STREAM]: PERMISSION.OPS_NOTIFICATION_MEDIA,
    [NOTIFICATION_EVENT.ANIME_RSS_TASK]: PERMISSION.OPS_NOTIFICATION_ANIME,
    [NOTIFICATION_EVENT.ANIME_RSS_SUBSCRIBE]: PERMISSION.OPS_NOTIFICATION_ANIME,
    [NOTIFICATION_EVENT.BANGUMI_IMAGE]: PERMISSION.OPS_NOTIFICATION_ANIME
});

/**
 * 按领域事件名推导默认受众（调用方未显式传 scopeType / scopeValue 时自动生效）
 * @param {string | null | undefined} event
 * @returns {{ scopeType: string, scopeValue: string }}
 */
export function resolveDefaultNotificationScope(event) {
    const cleanEvent = typeof event === 'string' ? event.trim() : '';
    const permission = NOTIFICATION_EVENT_DEFAULT_SCOPE[cleanEvent] || DEFAULT_NOTIFICATION_SCOPE.VALUE;
    return {
        scopeType: NOTIFICATION_SCOPE_TYPE.PERMISSION,
        scopeValue: permission
    };
}

/**
 * 领域事件元数据（供运维查询、前端展示与后续 ops MCP 自动生成 Schema 描述）
 * @readonly
 * @type {ReadonlyArray<{
 *   event: string,
 *   label: string,
 *   description: string,
 *   actions: ReadonlyArray<string>
 * }>}
 */
export const NOTIFICATION_EVENT_META = Object.freeze([
    Object.freeze({
        event: NOTIFICATION_EVENT.SCHEDULE_JOB,
        label: '定时任务调度',
        description: '定时任务重试耗尽彻底失败告警',
        actions: Object.freeze(['failed'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
        label: '番剧 RSS 任务',
        description: '番剧种子下载添加、添加失败、完成、部分/全部解析失败、解析超时及 MinIO/字幕上传失败',
        actions: Object.freeze(['added', 'add-failed', 'completed', 'partially-complete', 'resolve-failed', 'resolve-stale', 'minio-upload-failed', 'subtitle-upload-failed'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.ANIME_RSS_SUBSCRIBE,
        label: '番剧 RSS 订阅更新',
        description: 'RSS 订阅定时扫描更新结果汇总及用户个人追番收藏更新推送',
        actions: Object.freeze(['updated', 'favorite-updated'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.BANGUMI_IMAGE,
        label: 'Bangumi 封面同步',
        description: 'Bangumi 番剧封面同步成功与失败汇总',
        actions: Object.freeze(['sync-complete'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.MEDIA_MINIO,
        label: '媒体 MinIO 存储与下载',
        description: '媒体文件下载完成、MinIO IO/状态/URI 异常及自动重试超限/超时告警',
        actions: Object.freeze(['retry-exceeded', 'timeout-exceeded', 'io-failed', 'status-update-failed', 'uri-unresolvable', 'aria2-minio-missing'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.MEDIA_CRAWL,
        label: '媒体视频采集',
        description: '视频采集与入库汇总通知',
        actions: Object.freeze(['created', 'skipped'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.BILIVE_STREAM,
        label: 'B 站直播流与录制',
        description: '主播开播/下播状态提醒及直播录制流/文件/会话异常告警',
        actions: Object.freeze(['started', 'ended', 'record-anomaly'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.CLASH_SUBSCRIBE,
        label: 'Clash 订阅流量',
        description: '代理节点订阅流量同步报告',
        actions: Object.freeze(['traffic-report'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.TAILSCALE,
        label: 'Tailscale 密钥托管与巡检',
        description: 'Tailscale Auth-Key 自动轮换、对账异常、受管标签机器巡检提醒及僵尸机清理与熔断告警',
        actions: Object.freeze(['key-rotated', 'key-sync-failed', 'machine-scan-report', 'machine-cleanup-report', 'machine-cleanup-aborted'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.KURO_GAME_SIGN,
        label: '库洛游戏签到',
        description: '库洛账户每日自动签到报告',
        actions: Object.freeze(['sign-report'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.SYSTEM_CONFIG,
        label: '系统配置与基建',
        description: 'K3S ConfigMap 热更新与系统配置体检告警通知',
        actions: Object.freeze(['reloaded', 'config-audit-warning'])
    }),
    Object.freeze({
        event: NOTIFICATION_EVENT.MESSAGE,
        label: '通用消息',
        description: '未归类的兜底文本消息',
        actions: Object.freeze([])
    })
]);

/** 事件名 -> 元数据 快速索引 */
export const NOTIFICATION_EVENT_META_MAP = Object.freeze(
    Object.fromEntries(NOTIFICATION_EVENT_META.map((item) => [item.event, item]))
);

/** 带默认受众权限的事件元数据快照（供前端与 ops MCP 自省展示） */
export const NOTIFICATION_EVENT_META_WITH_SCOPE = Object.freeze(
    NOTIFICATION_EVENT_META.map((item) => Object.freeze({
        ...item,
        defaultScope: NOTIFICATION_EVENT_DEFAULT_SCOPE[item.event] || DEFAULT_NOTIFICATION_SCOPE.VALUE
    }))
);
