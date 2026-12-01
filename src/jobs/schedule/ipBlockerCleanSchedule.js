import { ipBlocker } from "#core/instance/ipBlocker.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * IP 拦截器过期缓存与封禁记录清理定时任务
 * 每 5 分钟执行一次，清理超出时间窗口的正常统计与已解封的 IP 记录（静默执行）
 */
export default defineScheduleJob({
    scheduleKey: "ipBlockerClean",
    jobName: "Ip Blocker Clean",
    defaultCron: "0 0/5 * * * *",
    ignoreOutput: true,
    meta: {
        title: "IP 拦截缓存清理",
        description: "清理超出统计窗口的访问记录与已过期解封的 IP 缓存",
        group: SCHEDULE_GROUP.SYSTEM,
        tags: ["清理", "安全"],
        order: 20
    },
    jobCallback: () => ipBlocker.clean()
});