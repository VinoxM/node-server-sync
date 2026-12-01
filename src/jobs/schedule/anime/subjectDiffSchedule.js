import { updateNotFinSubjects } from "#modules/anime/service/bangumi/bangumiDiffService.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

export default defineScheduleJob({
    scheduleKey: "subjectDiff",
    jobName: "Bangumi Subject Diff",
    defaultCron: "0 20 4 * * *",
    meta: {
        title: "连载番剧信息比对",
        description: "比对未完结番剧在 Bangumi 上的元数据变更并更新入库",
        group: SCHEDULE_GROUP.ANIME,
        tags: ["同步", "Bangumi"],
        order: 30
    },
    jobCallback: () => updateNotFinSubjects()
});