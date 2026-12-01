/**
 * 定时任务内置业务分组枚举
 * 仅用于管理后台分组展示与筛选，不影响任何调度执行逻辑
 * @readonly
 * @enum {string}
 */
export const SCHEDULE_GROUP = Object.freeze({
    /** 番剧与订阅 */
    ANIME: 'anime',
    /** 媒体与直播 */
    MEDIA: 'media',
    /** 系统维护与统计 */
    SYSTEM: 'system',
    /** 外部服务集成 */
    INTEGRATION: 'integration',
    /** 通用/默认兜底分组 */
    GENERAL: 'general'
});
