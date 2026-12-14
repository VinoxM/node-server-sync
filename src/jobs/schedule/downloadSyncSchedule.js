import { defineScheduleJob } from '#utils/defineUtil.js';
import { SCHEDULE_GROUP } from '#constants/scheduleConst.js';
import { syncDownloadingTorrents } from '#modules/anime/service/rss/rssTaskService.js';
import { syncMediaAria2Tasks } from '#modules/media/service/mediaTaskService.js';

/**
 * 外部下载器进度统一轮询同步与僵尸任务巡检
 * 每 1 分钟并行执行两路独立巡检（Promise.allSettled 故障与耗时互不阻塞）：
 * 1. qBittorrent（番剧 RSS 下载）：巡检 DOWNLOADING 任务，100% 时通过 CAS 抢占自动入队解析入库，并告警滞留 RESOLVING 任务；
 * 2. Aria2（媒体离线下载）：巡检 PREPARED / DOWNLOADING 任务，兜底接管漏掉 WebSocket 回调的完成/失败任务，回填路径并恢复滞留 UPLOADING 记录。
 *
 * 支持按下载器粒度热开关：
 * - `rss.torrentSync.enable`（默认 true）
 * - `media.aria2Sync.enable`（默认 true）
 */
export default defineScheduleJob({
    scheduleKey: "downloadSync",
    jobName: "Download Progress Sync",
    defaultCron: "0 */1 * * * *",
    ignoreOutput: true,
    abortable: true,
    immediate: false,
    meta: {
        title: "外部下载器进度同步与兜底巡检",
        description: "定时并行巡检 qBittorrent 与 Aria2 下载完成状态，自动触发入库并清理异常滞留任务",
        group: SCHEDULE_GROUP.INTEGRATION,
        tags: ["同步", "下载"],
        order: 15
    },
    jobCallback: async (signal) => {
        const tasks = [];

        if (__env.get('rss.torrentSync.enable', true) !== false) {
            tasks.push({
                name: 'qBittorrent(RSS)',
                promise: Promise.resolve().then(() => syncDownloadingTorrents(signal))
            });
        }

        if (__env.get('media.aria2Sync.enable', true) !== false) {
            tasks.push({
                name: 'Aria2(Media)',
                promise: Promise.resolve().then(() => syncMediaAria2Tasks(signal))
            });
        }

        if (tasks.length === 0) return;

        const results = await Promise.allSettled(tasks.map(t => t.promise));
        results.forEach((res, idx) => {
            if (res.status === 'rejected') {
                const err = res.reason;
                __log.error(`[DownloadSync] ${tasks[idx].name} sync failed: ${err?.message ?? err}`, err);
            }
        });
    }
});
