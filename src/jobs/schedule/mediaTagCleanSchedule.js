import { cleanUnusedTags } from "#modules/media/service/mediaVideoService.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * 媒体孤儿标签与脏映射定时清理任务
 * 每天凌晨 3:30 执行一次，自动清理脏 video_tag_map 映射及无任何视频引用的孤儿标签
 */
export default defineScheduleJob({
    scheduleKey: "mediaTagClean",
    jobName: "Media Tag Clean",
    defaultCron: "0 30 3 * * *",
    ignoreOutput: true,
    jobCallback: () => cleanUnusedTags()
});
