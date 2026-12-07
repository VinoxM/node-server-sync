import { pushNotification } from "#api/sockets/notification.js";
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from "#modules/notification/constants/notificationConst.js";
import { kuroGameSignAll } from "#modules/kuro/service/kuroService.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * 库洛游戏 (Kuro Game) 鸣潮/战双每日全员自动签到定时任务
 * 每天凌晨 00:00:05 触发，自动为所有已绑定 Token 的账户执行签到并将结果推送到 WebSocket 通知
 */
export default defineScheduleJob({
    scheduleKey: "kuroGameSign",
    jobName: "Kuro Game Sign",
    defaultCron: "5 0 0 * * *",
    meta: {
        title: "库洛游戏自动签到",
        description: "为所有已绑定 Token 的库洛账户执行每日签到并推送通知",
        group: SCHEDULE_GROUP.INTEGRATION,
        tags: ["签到", "通知"],
        order: 20,
        triggerNotice: "将立即为全部已绑定账号执行签到"
    },
    jobCallback: () => kuroGameSignAll().then(data => {
        const { handleCount, errorCount } = data;
        __log.info(`[Kuro MC Sign] 签到成功${handleCount - errorCount}个, 失败${errorCount}个`);
        pushNotification({
            event: NOTIFICATION_EVENT.KURO_GAME_SIGN,
            title: '库洛游戏每日自动签到',
            message: `签到成功 ${handleCount - errorCount} 个, 失败 ${errorCount} 个`,
            extra: {
                action: 'sign-report',
                level: errorCount > 0 ? NOTIFICATION_LEVEL.WARN : NOTIFICATION_LEVEL.SUCCESS,
                ...data
            }
        }, 'Schedule');
    })
});