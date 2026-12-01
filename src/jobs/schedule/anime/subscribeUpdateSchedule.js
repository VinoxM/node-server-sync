import { defineScheduleJob } from '#utils/defineUtil.js';
import { SCHEDULE_GROUP } from '#constants/scheduleConst.js';
import { autoUpdateSubscribe } from '#modules/anime/service/rss/rssScheduleService.js';

export default defineScheduleJob({
    scheduleKey: "subscribeUpdate",
    jobName: "RSS Subscribe Update",
    defaultCron: "0 7/30 * * * *",
    retry: {
        maxCount: 3,
        interval: 3 * 1000
    },
    immediate: false,
    meta: {
        title: "番剧 RSS 订阅更新",
        description: "轮询检查已订阅番剧的 RSS 源更新并入库可下载条目",
        group: SCHEDULE_GROUP.ANIME,
        tags: ["同步", "RSS"],
        order: 10
    },
    jobCallback: () => autoUpdateSubscribe()
});