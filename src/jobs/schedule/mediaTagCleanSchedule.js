import { cleanEmptyAuthor, cleanUnusedTags } from "#modules/media/service/mediaVideoService.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * 媒体脏标签与空作者定时清理任务
 * 每天凌晨 3:30 执行一次，自动清理脏 video_tag_map 映射、无视频引用的孤儿标签及无作品的空作者
 */
export default defineScheduleJob({
    scheduleKey: "mediaTagClean",
    jobName: "Media Tag & Empty Author Clean",
    defaultCron: "0 30 3 * * *",
    ignoreOutput: true,
    meta: {
        title: "媒体脏标签与空作者清理",
        description: "清理 video_tag_map 脏映射、无视频引用的孤儿标签及全分类无作品的空作者",
        group: SCHEDULE_GROUP.MEDIA,
        tags: ["清理", "数据库"],
        order: 30
    },
    jobCallback: async () => {
        const tagResult = await cleanUnusedTags();
        const emptyAuthors = await cleanEmptyAuthor();
        return { ...tagResult, emptyAuthors };
    }
});
