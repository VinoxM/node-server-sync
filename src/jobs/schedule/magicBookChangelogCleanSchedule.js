import { cleanExpiredChangelog } from "#modules/magicBook/service/syncService.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * Magic Book 增量同步流水历史数据修剪定时任务
 * 每天凌晨 3:00 执行一次，自动清理保留 7 天之前的变更流水
 */
export default defineScheduleJob({
    scheduleKey: "magicBookChangelogClean",
    jobName: "Magic Book Changelog Clean",
    defaultCron: "0 0 3 * * *",
    ignoreOutput: true,
    meta: {
        title: "Magic Book 流水修剪",
        description: "清理保留 7 天之前的 Magic Book 增量同步变更流水",
        group: SCHEDULE_GROUP.SYSTEM,
        tags: ["清理", "数据库"],
        order: 30
    },
    jobCallback: () => cleanExpiredChangelog(7)
});
