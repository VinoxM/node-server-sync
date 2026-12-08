import { defineSocketChannel } from '#utils/defineUtil.js';
import { NOTIFICATION_CHANNEL } from '#modules/notification/constants/notificationConst.js';
import { pushRssSubscription as pushUnifiedRssSubscription } from '#modules/notification/service/notificationService.js';

const channel = NOTIFICATION_CHANNEL.RSS_SUBSCRIPTION;

/**
 * 兼容导出：统一委托至 notificationService.pushRssSubscription（按收藏用户写扩散 + SSE 定向推送）
 */
export function pushRssSubscription(message, createBy) {
    return pushUnifiedRssSubscription(message, createBy);
}

/**
 * 已禁用：旧版 RSS 订阅更新 WebSocket 频道 (`/channel/rssSubscription`)
 * 已由统一认证 SSE 频道 (`POST /events/notification`, logical channel = 'rssSubscription') 替代
 */
export default defineSocketChannel({
    channel,
    disabled: true,
    secret: 'mAou5820.rss.subscription',
    printMessage: false,
    onConnect: (client) => {
        client.close();
    },
    onMessage: () => {}
});
