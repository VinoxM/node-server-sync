import { defineSocketChannel } from '#utils/defineUtil.js';
import {
    NOTIFICATION_CHANNEL,
    NOTIFICATION_EVENT
} from '#modules/notification/constants/notificationConst.js';
import {
    getNotification,
    pushNotification as pushUnifiedNotification
} from '#modules/notification/service/notificationService.js';

const channel = NOTIFICATION_CHANNEL.NOTIFICATION;

function sendNotificationByLastId(client, lastId) {
    getNotification(channel, lastId, 10).then(notifyList => {
        if (Array.isArray(notifyList) && notifyList.length > 0) {
            notifyList.forEach(ntf => {
                let parsedExtra = ntf.extra;
                if (typeof parsedExtra === 'string') {
                    try {
                        parsedExtra = JSON.parse(parsedExtra);
                    } catch {}
                }
                client.send({
                    id: ntf.id,
                    event: ntf.event || NOTIFICATION_EVENT.MESSAGE,
                    title: ntf.title || null,
                    message: ntf.message || '',
                    extra: parsedExtra,
                    createTime: ntf.createTime,
                    createBy: ntf.createBy
                });
            });
        }
    });
}

/**
 * 兼容导出：统一委托至 notificationService.pushNotification（落库 + SSE 受众投递）
 */
export function pushNotification(payload, createBy) {
    return pushUnifiedNotification(payload, createBy);
}

/**
 * 旧版全局系统通知 WebSocket 频道 (`/channel/notification`)
 * 过渡期暂保留，待全部 magic-book 客户端切换至 `POST /events/notification` SSE 后下线
 */
export default defineSocketChannel({
    channel,
    secret: 'mAou5820.notification',
    printMessage: true,
    onConnect: (client, searchParams) => {
        client.send('Welcome.');
        const lastId = parseInt(searchParams.get('lastId') ?? '0') || 0;
        sendNotificationByLastId(client, lastId);
    },
    onMessage: () => {}
});
