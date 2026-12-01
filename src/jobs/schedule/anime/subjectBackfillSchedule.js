import { backfillSubjectSummaryMultiSchedule } from "#modules/anime/service/subject/subjectScheduleService.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * 番剧多语言简介批量回填定时任务
 * 每天凌晨 03:00 触发，为缺失多语言简介的番剧条目批量补全简介信息
 */
export default defineScheduleJob({
    scheduleKey: "subjectBackfill",
    jobName: "Subject Summary Multi Backfill",
    defaultCron: "0 0 3 * * *",
    abortable: true,
    meta: {
        title: "番剧多语言简介回填",
        description: "批量补全缺失多语言简介的番剧条目信息",
        group: SCHEDULE_GROUP.ANIME,
        tags: ["回填", "AI"],
        order: 40,
        triggerNotice: "可能触发批量外部/模型调用，耗时较长"
    },
    jobCallback: (signal) => backfillSubjectSummaryMultiSchedule(signal)
});