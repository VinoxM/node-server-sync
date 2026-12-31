import { flushHanime1 } from "#modules/media/service/crawl/hanime1/index.js";
import { SCHEDULE_GROUP } from "#constants/scheduleConst.js";
import { defineScheduleJob } from "#utils/defineUtil.js";

/**
 * 定时爬虫服务
 */
export default defineScheduleJob({
    scheduleKey: "mediaCrawl",
    jobName: "Media Crawl",
    defaultCron: "0 14 0/2 * * *",
    ignoreOutput: true,
    abortable: true,
    meta: {
        title: "媒体源定时爬虫",
        description: "定时抓取外部媒体源最新内容并同步入库",
        group: SCHEDULE_GROUP.MEDIA,
        tags: ["爬虫", "同步"],
        order: 20,
        triggerNotice: "手动触发将立即发起远程抓取，请注意频率"
    },
    jobCallback: async (signal) => {
        await flushHanime1(signal);
    }
});