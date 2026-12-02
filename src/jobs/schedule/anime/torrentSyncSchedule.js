import { defineScheduleJob } from '#utils/defineUtil.js';
import { SCHEDULE_GROUP } from '#constants/scheduleConst.js';
import { syncDownloadingTorrents } from '#modules/anime/service/rss/rssTaskService.js';

/**
 * qBittorrent 下载任务轮询同步与僵尸解析任务巡检
 * 每 1 分钟检查一次处于 DOWNLOADING 状态的任务，发现进度 100% 时通过 CAS 抢占自动入队解析入库；
 * 同时检测长时间停留在 RESOLVING 状态的超时任务并告警。
 */
export default defineScheduleJob({
    scheduleKey: "torrentSync",
    jobName: "Torrent Download Sync",
    defaultCron: "0 */1 * * * *",
    abortable: true,
    immediate: false,
    meta: {
        title: "番剧种子下载进度轮询",
        description: "定时检查 qBittorrent 下载完成状态并自动触发解析入库与超时巡检",
        group: SCHEDULE_GROUP.ANIME,
        tags: ["同步", "下载"],
        order: 15
    },
    jobCallback: (signal) => syncDownloadingTorrents(signal)
});
