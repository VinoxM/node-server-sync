/**
 * Notification 统一业务服务门面 (Facade)
 * 仅对外暴露上层可直接调用的高频通知发布、受众查询、流控制与标准枚举，隐藏底层仓储与序列化细节
 */

// ==================== 1. 通知发布与写扩散 ====================
export {
    pushNotification,
    pushUserNotification,
    pushBroadcastNotification,
    pushRssSubscription
} from './service/notificationService.js';

// ==================== 2. 在线流控制、查询与元数据 ====================
export {
    disconnectNotificationStreams,
    getAccessibleNotifications,
    queryNotifications,
    listNotificationEventMeta
} from './service/notificationService.js';

// ==================== 3. 通知领域常量与枚举 ====================
export {
    NOTIFICATION_CHANNEL,
    NOTIFICATION_EVENT,
    NOTIFICATION_EVENT_DEFAULT_SCOPE,
    NOTIFICATION_LEVEL,
    NOTIFICATION_SCOPE_TYPE,
    resolveDefaultNotificationScope
} from './constants/notificationConst.js';
