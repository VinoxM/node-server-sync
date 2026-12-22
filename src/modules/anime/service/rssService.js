import rssEpisodeRep from '#modules/anime/repository/rss/rssEpisodeRep.js';
import rssSubtitleRep from '#modules/anime/repository/rss/rssSubtitleRep.js';
import { generateMinioSourceSafely } from '#modules/media/service/mediaMinioService.js';
import rssFontsRep from '#modules/anime/repository/rss/rssFontsRep.js';
import subscribeRep from '#modules/anime/repository/subscribeRep.js';
import subjectsRep from '#modules/anime/repository/subjectsRep.js';
import { getAnimeProgress } from '#modules/anime/service/animeProgressService.js';
import rssTaskRep from '../repository/rss/rssTaskRep.js';

/**
 * 获取 RSS 异常处理卡片概览数量（解析失败剧集数、字幕失败数与任务失败数）
 * @returns {Promise<{ episodeFailedCount: number, subtitleFailedCount: number, taskFailedCount: number }>}
 */
export async function getRssCardFailedViews() {
    const episodeFailedCount = await rssEpisodeRep.selectFailedCount();
    const subtitleFailedCount = await rssSubtitleRep.selectFailedCount();
    const taskFailedCount = await rssTaskRep.selectFailedCount();
    return {
        episodeFailedCount,
        subtitleFailedCount,
        taskFailedCount
    };
}

/**
 * 根据订阅 ID 和集数获取视频播放源、内嵌字幕及关联字体资源
 * @param {number|string} rssSubsId - 订阅 ID
 * @param {number|string} episode - 集数/话数
 * @returns {Promise<{ url: string|null, subtitles: Array<{ url: string, fonts: Array<string>, title: string }>, unsupportedFonts: string[], title: string|null, sources: Array<{ episode: number|string, title: string }>, currentTime: number|null }>}
 */
export async function getRssEpisodeSource(rssSubsId, episode, userInfo) {
    const subject = await subjectsRep.selectOneVisibleBySubsId(rssSubsId);
    subject || __throwMessage('Subject not exists.');
    const title = __isNotBlank(subject.nameCN) ? subject.nameCN : subject.name;
    const sourcesData = await rssEpisodeRep.selectSourceBySubsIdAndEpisode(rssSubsId);
    let episodeData = null;
    const episodes = [];
    const sources = []
    sourcesData.data.forEach(r => {
        if (r.episode === episode) {
            episodeData = r;
        }
        episodes.push(episode);
        sources.push({ episode: r.episode, title: `${title} - ${r.episode}` });
    })
    const result = {
        url: null,
        subtitles: [],
        unsupportedFonts: [],
        title: null,
        currentTime: null,
        sources
    };
    if (episodeData?.minioLink) {
        result.url = generateMinioSourceSafely(episodeData.minioLink);
        result.title = `${title} - ${episode}`;
        const { data } = await rssSubtitleRep.selectBySubsIdAndEpisode(rssSubsId, episode);
        const unsupportedFontSet = new Set();
        for (const subtitle of data) {
            const { minioLink, fonts, title } = subtitle;
            const obj = { url: generateMinioSourceSafely(minioLink), fonts, title };
            if (__isNotBlank(fonts)) {
                const fontNameArr = fonts.split(',');
                const fontArr = await rssFontsRep.selectByTitles(fontNameArr);
                fontNameArr.forEach(f => fontArr.some(_f => _f.title === f) || unsupportedFontSet.add(f));
                obj.fonts = fontArr.map(f => generateMinioSourceSafely(f.minioLink));
            }
            result.subtitles.push(obj);
        }
        result.unsupportedFonts = Array.from(unsupportedFontSet);
    }
    const progressData = await getAnimeProgress(userInfo, subject.id, episode);
    result.currentTime = progressData?.currentTime;
    return result;
}

/**
 * 根据番剧 ID 获取对应的订阅规则配置
 * @param {number|string} subjectId - 番剧 ID
 * @returns {Promise<any>}
 */
export async function getSubscribeBySubjectId(subjectId) {
    const subscribe = await subscribeRep.selectBySubjectId(subjectId);
    if (!subscribe) return subscribe;
    const { regex, nameAlias, ...rest } = subscribe;
    return {
        ...rest,
        regex: JSON.parse(regex || '[]'),
        nameAlias: JSON.parse(nameAlias || '[]')
    };
}

/**
 * 更新番剧订阅配置
 * @param {Object} body - 订阅更新载荷
 * @param {number|string} body.subsId - 订阅 ID
 * @returns {Promise<{ rows: number }>}
 */
export async function updateSubscribe(body) {
    const { subsId, ...rest } = body;
    return subscribeRep.updateOne({ ...rest, id: subsId });
}

/**
 * 根据条目 ID 查询番剧订阅的简短信息, 以及 任务列表/剧集列表/失败剧集列表/字幕列表
 * @param {number} subjectId - 条目 ID
 * @returns {Promise<{ subscribe: any|null, tasks: Array<any>|undefined, episodes: Array<any>|undefined, failedEpisodes: Array<any>|undefined, subtitles: Array<any>|undefined }>}
 */
export async function getSubjectSubscribeTasks(subjectId) {
    const result = { subscribe: null };
    const subscribe = await subscribeRep.selectBySubjectId(subjectId);
    if (subscribe) {
        result.subscribe = subscribe;
        const { id: rssSubsId } = subscribe;
        const { data: tasks } = await rssTaskRep.selectBySubsIdWithResultExists(rssSubsId);
        const { data: episodes } = await rssEpisodeRep.selectBySubsId(rssSubsId);
        const { data: failedEpisodes } = await rssEpisodeRep.selectFailedBySubsId(rssSubsId);
        const { data: subtitles } = await rssSubtitleRep.selectBySubsId(rssSubsId);
        result.episodes = episodes;
        result.failedEpisodes = failedEpisodes;
        result.subtitles = subtitles;
        result.tasks = tasks;
    }
    return result;
}