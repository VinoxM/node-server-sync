import { getCurSeason } from "#utils/dateUtil.js";
import rssEpisodeRep from "#modules/anime/repository/rss/rssEpisodeRep.js";
import { SUBJECT_PLATFORM_DEFAULT, SUBJECT_PLATFORM_IS_SHORT } from "#modules/anime/constants/subjectConstant.js";
import rssResultRep from "#modules/anime/repository/rss/rssResultRep.js";
import rssTrackerRep from "#modules/anime/repository/rss/rssTrackerRep.js";
import subjectsRep from "#modules/anime/repository/subjectsRep.js";
import { handleSubjectView } from "#modules/anime/service/subject/subjectService.js";
import rssTaskRep from "#modules/anime/repository/rss/rssTaskRep.js";
import { filterUserRssFavoritesWithUid } from "#modules/account/service/rssFavoritesService.js";
import { getAnimeEpisodesProgress, getAnimeProgressList } from "#modules/anime/service/animeProgressService.js";
import { EPISODE_STATUS } from "#modules/anime/constants/rssTaskStatusConst.js";
import { handleCalendar } from "#utils/subjectUtil.js";

/**
 * 获取当前季度的全量番剧放送日历数据
 * @param {UserInfo} [userInfo] - 用户信息
 * @returns {Promise<Array<import('#types/animeTypes.d.ts').AnimeCalendarItem>>}
 */
export async function getAnimeCalendar(userInfo) {
    const season = getCurSeason();
    const { rows, data } = await subjectsRep.selectVisibleBySeason(season.join('-'));
    return rows > 0 ? handleCalendar(data, userInfo) : [];
}

/**
 * 复合条件检索番剧数据列表（支持分页与日历模式判定）
 * @param {Object} body - 搜索参数
 * @param {number} [body.pageNum] - 页码
 * @param {number} [body.pageSize] - 单页条数
 * @param {number} [body.viewMode] - 视图模式 (0: 卡片分页模式, 其他: 全量日历模式)
 * @param {Record<string, any>} [body.filters] - 额外过滤条件
 * @param {UserInfo} [userInfo] - 当前登录用户信息
 * @returns {Promise<{ record: Array<any>, total: number, pageNum?: number, pageSize?: number, calendarable: boolean }>}
 */
export async function searchAnime(body, userInfo) {
    const { pageNum, pageSize, viewMode, ...filters } = body;
    const includeNsfw = Boolean(userInfo);
    const total = await subjectsRep.selectVisibleByFiltersCount(filters, includeNsfw);
    const calendarable = total <= 100;
    const cardMode = viewMode === 0;
    const queryPageNum = cardMode ? pageNum : undefined;
    const queryPageSize = cardMode ? pageSize : undefined;
    const { rows, data } = await subjectsRep.selectVisibleByFilters(filters, includeNsfw, queryPageNum, queryPageSize);
    const record = rows > 0 ? handleCalendar(data, userInfo) : [];
    return { record, total, pageNum: queryPageNum, pageSize: queryPageSize, calendarable };
}

/**
 * 根据番剧 ID 获取前台展示用的完整番剧详情（含别名、Staff、角色声优、RSS 抓取结果、已入库剧集及用户播放进度）
 * @param {number} id - 番剧 ID
 * @param {UserInfo} [userInfo] - 当前登录用户信息 (用于加载已入库剧集和播放进度)
 * @returns {Promise<any>}
 */
export async function getAnimeInformation(id, userInfo) {
    const subject = await subjectsRep.selectOneByIdForView(id);
    subject || __throwMessage('Anime not exists.');
    const subjectView = handleSubjectView(subject);
    const subsId = subject.subsId;
    const results = await getRssResultsByRssSubscribeId(subsId, userInfo);
    let episodes = undefined;
    if (userInfo) {
        episodes = await getRssEpisodesByRssSubscribeId(subsId);
    }
    if (__isNotEmptyArray(episodes)) {
        const episodeArr = [];
        episodes = episodes.map(ep => (ep.status === EPISODE_STATUS.COMPLETE && episodeArr.push(ep.episode), { id: ep.id, episode: ep.episode, status: ep.status }))
            .toSorted((a, b) => a.episode - b.episode);
        const { map } = await getAnimeEpisodesProgress(userInfo, id, episodeArr);
        episodes = episodes.map(ep => {
            if (map[ep.episode]) {
                return {
                    ...ep,
                    progress: map[ep.episode]
                };
            }
            return ep;
        });
    }
    const { summary, summaryMulti, ...rest } = subjectView;
    return {
        ...rest,
        summary: summaryMulti?.cn || summaryMulti?.jp || summary,
        fin: Boolean(subject.fin),
        results,
        episodes
    };
}

/**
 * 根据订阅 ID 查询关联的 RSS 抓取结果及下载任务关联状态
 * @param {number|string} rssSubsId - 订阅 ID
 * @param {UserInfo} [userInfo] - 用户信息
 * @returns {Promise<Array<any>>}
 */
async function getRssResultsByRssSubscribeId(rssSubsId, userInfo) {
    const results = [];
    const { data } = await rssResultRep.selectRssResultsByPid(rssSubsId, true);
    const tasks = [];
    if (userInfo) {
        const taskRes = await rssTaskRep.selectBySubsId(rssSubsId);
        taskRes.rows && tasks.push(...taskRes.data);
    }
    for (const item of data) {
        const { tracker, hide, pid, sort, ...result } = item;
        const trackers = await rssTrackerRep.selectHostsByIds((item.tracker ?? '').split(','));
        const torrent = [item.torrent, trackers.join('&tr=')].join('&tr=');
        result.torrent = 'magnet:?xt=urn:btih:' + torrent;
        const task = tasks.find(t => t.rssResultId === item.id);
        if (task) {
            result.taskId = task.id;
            result.taskStatus = task.status;
        }
        results.push(result);
    }
    return results;
}

/**
 * 根据订阅 ID 获取已成功解析入库的剧集列表
 * @param {number|string} rssSubsId - 订阅 ID
 * @returns {Promise<Array<any>>}
 */
async function getRssEpisodesByRssSubscribeId(rssSubsId) {
    return rssEpisodeRep.selectBySubsId(rssSubsId).then(({ data }) => data);
}

/**
 * 获取当前登录用户收藏的番剧列表（日历紧凑视图）
 * @param {UserInfo} userInfo - 用户信息
 * @returns {Promise<Array<import('#types/animeTypes.d.ts').AnimeCalendarItem>>}
 */
export async function getUserFavoitesAnime(userInfo) {
    userInfo || __throwMessage("Permission denied.", -401, 401);
    const uid = userInfo.id;
    const rssFavorites = await filterUserRssFavoritesWithUid(uid);
    if (__isEmptyArray(rssFavorites)) return [];
    const subsIds = rssFavorites.map(o => o.rssSubscribeId);
    const { data: subjects } = await subjectsRep.selectVisibleBySubsIds(subsIds);
    const subjectMap = new Map();
    for (const subsId of subsIds) {
        const index = subjects.findIndex(s => s.subsId === subsId);
        if (index > -1) {
            subjectMap.set(subsId, ...subjects.splice(index, 1));
        }
    }
    const results = Array.from(subjectMap.values());
    return handleCalendar(results, userInfo);
}

/**
 * 格式化播放历史记录中的番剧展示对象
 * @param {Object} obj - 数据库条目记录
 * @param {number} currentTime - 当前已播放进度时间（秒）
 * @param {number} duration - 视频总时长（秒）
 * @param {string|number} episode - 当前播放的话数/集数
 * @returns {Object}
 */
function handlePlayHistorySubject(obj, currentTime, duration, episode) {
    const { platform, metaTags, nameAlias, nsfw, ...rest } = obj;
    const isTV = obj.platform === SUBJECT_PLATFORM_DEFAULT || JSON.parse(obj.metaTags || '[]').includes?.(SUBJECT_PLATFORM_DEFAULT);
    const isShort = obj.platform === SUBJECT_PLATFORM_IS_SHORT;
    return {
        ...rest,
        nameAlias: JSON.parse(nameAlias || '[]'),
        nsfw: Boolean(nsfw),
        isTV,
        isShort,
        platform: isShort ? SUBJECT_PLATFORM_DEFAULT : platform,
        currentTime,
        duration,
        episode
    };
}

/**
 * 分页获取当前登录用户的番剧播放历史记录列表
 * @param {UserInfo} userInfo - 用户信息
 * @param {number} pageNum - 页码
 * @param {number} pageSize - 单页条数
 * @returns {Promise<{ record: Array<any>, total: number, pageNum: number, pageSize: number }>}
 */
export async function getUserPlayHistory(userInfo, pageNum, pageSize) {
    const result = await getAnimeProgressList(userInfo, pageNum, pageSize);
    const { list, total, ...rest } = result;
    const record = [];
    let filteredCount = 0;

    const parsedItems = [];
    const subjectIdSet = new Set();
    for (const item of list) {
        const [subjectIdStr, episode] = __isNotBlank(item.videoId) ? item.videoId.split(':') : [];
        const subjectId = Number(subjectIdStr);
        if (__isAnyBlank(subjectIdStr, episode) || Number.isNaN(subjectId)) {
            filteredCount++;
            continue;
        }
        parsedItems.push({ ...item, subjectId, episode });
        subjectIdSet.add(subjectId);
    }

    if (subjectIdSet.size > 0) {
        const { data, rows } = await subjectsRep.selectVisibleBySubjectIds(Array.from(subjectIdSet));
        const subjectMap = new Map();
        if (rows > 0) {
            for (const subject of data) {
                subjectMap.set(subject.id, subject);
            }
        }

        const episodePairs = [];
        const pairKeySet = new Set();
        const matchedItems = [];
        for (const item of parsedItems) {
            const subject = subjectMap.get(item.subjectId);
            if (!subject) {
                filteredCount++;
                continue;
            }
            matchedItems.push({ item, subject });
            const pairKey = `${subject.subsId}:${item.episode}`;
            if (!pairKeySet.has(pairKey)) {
                pairKeySet.add(pairKey);
                episodePairs.push({ rssSubsId: subject.subsId, episode: item.episode });
            }
        }

        const playableSet = new Set();
        if (episodePairs.length > 0) {
            const { data: playableEpisodes, rows: playableRows } = await rssEpisodeRep.selectPlayableEpisodesByPairs(episodePairs);
            if (playableRows > 0) {
                for (const ep of playableEpisodes) {
                    playableSet.add(`${ep.rssSubsId}:${ep.episode}`);
                }
            }
        }

        for (const { item, subject } of matchedItems) {
            if (!playableSet.has(`${subject.subsId}:${item.episode}`)) {
                filteredCount++;
                continue;
            }
            record.push(handlePlayHistorySubject(subject, item.currentTime, item.duration, item.episode));
        }
    }

    return {
        ...rest,
        total: Math.max(record.length, (total ?? 0) - filteredCount),
        record
    };
}