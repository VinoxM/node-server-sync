import { defineScheduleJob } from '#utils/defineUtil.js';
import { SCHEDULE_GROUP } from '#constants/scheduleConst.js';
import { backfillUnresolvedResultEpisodesWithAi } from '#modules/anime/service/rss/rssResultService.js';
import { backfillFailedEpisodesWithAi } from '#modules/anime/service/rss/rssEpisodeService.js';
import { updateSubscribesFin } from '#modules/anime/service/rss/rssScheduleService.js';

/**
 * 番剧集数本地小模型 (Qwen2.5-3B) 异步兜底回填定时任务
 * 每 2 小时 20 分错峰触发：
 * 1. 扫描 rss_result 中正则未命中 (episode='-') 且尚未尝试的记录并回填集数，必要时复核完结状态；
 * 2. 扫描 rss_episode_failed 中待处理的 RESOLVE_FAILED 记录，生成 AI 建议集数或识别 NCOP/PV 非正片。
 */
export default defineScheduleJob({
    scheduleKey: "episodeBackfill",
    jobName: "Episode AI Backfill",
    defaultCron: "0 20 */2 * * *",
    abortable: true,
    immediate: false,
    meta: {
        title: "番剧集数 AI 兜底回填",
        description: "使用本地 Qwen 小模型异步回填正则未命中的 RSS 条目与异常剧集集数",
        group: SCHEDULE_GROUP.ANIME,
        tags: ["回填", "AI"],
        order: 45,
        triggerNotice: "将串行调用本地 Qwen2.5-3B 模型进行推理，可能耗时较长"
    },
    jobCallback: async (signal) => {
        const resultStats = await backfillUnresolvedResultEpisodesWithAi(signal);
        if (!signal?.aborted && resultStats.resolvedPids?.length > 0) {
            await updateSubscribesFin(resultStats.resolvedPids);
        }
        if (signal?.aborted) {
            return { resultStats, failedStats: null };
        }
        const failedStats = await backfillFailedEpisodesWithAi(signal);
        return { resultStats, failedStats };
    }
});
