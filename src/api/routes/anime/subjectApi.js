import apiMethodConst from '#constants/apiMethodConst.js';
import { defineRoutes } from '#utils/defineUtil.js';
import { checkBodyKeyMatch, checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray, checkBodyKeysExists, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import {
    getExistsSeasons, getSubjectForEdit, getSubjectForEditView,
    handleSubjectView, searchSubjects, updateSubjectFin,
    updateSubjectHide, updateSubjectIsShort, updateSubjectNsfw, updateSubjectSeason,
    updateSubjectSummaryMulti,
    updateSubjectTotalEpisodes
} from '#modules/anime/service/subject/subjectService.js';
import { fetchAndCleanBangumiSubject, pullAnimeSubjects, pullCleanedBangumiSubject } from '#modules/anime/service/subject/subjectPullService.js';
import { SUPPORTED_SUBJECT_API_PULL_UPDATE_COLUMN } from '#modules/anime/entity/subjectResultMap.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { getNextSeason } from '#utils/dateUtil.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage, authPublic } from '#modules/account/utils/authPolicyUtil.js';

const { GET, POST } = apiMethodConst;
const needAuth = authManage(PERMISSION.ANIME_MANAGE);
const needSecret = () => 'mAou5820.anime.subject';
const SEASON_MATCHER = /[0-9]{4}-(01|04|07|10)/;

/**
 * 番剧条目管理与维护后台路由模块 (`/anime/subject/*`)
 */
export default defineRoutes({
    basePath: '/anime/subject',
    defaults: {
        needAuth,
        needSecret,
        allowCIDR
    },

    /**
     * 获取数据库中已存在的所有番剧季度列表（node-anime 游客筛选页共用）
     */
    '/getSeasons': {
        method: GET,
        needAuth: authPublic(),
        allowCIDR: undefined,
        callback: () => getExistsSeasons()
    },

    /**
     * 根据季度与名称模糊搜索番剧（后台编辑列表）
     * 请求体参数：{ season: '2026-10', name?: string }
     */
    '/searchSubjects': {
        method: POST,
        preCheck: req => checkBodyKeysExists(req, ['name', 'season'])
            && __isNotBlank(req.body.season)
            && checkBodyKeyMatch(req, 'season', [SEASON_MATCHER]),
        callback: req => {
            const { season, name } = req.body;
            return searchSubjects(season, name);
        }
    },

    /**
     * 获取指定番剧在指定季度的编辑视图信息（用于续订/连载配置）
     * 请求体参数：{ id: number, season: string }
     */
    '/getSubjectForRenew': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'id'),
        callback: req => {
            const { id, season } = req.body;
            return getSubjectForEditView(id, season);
        }
    },

    /**
     * 获取单条番剧编辑详情（回填封面与角色的原始网络图片地址）
     * 请求体参数：{ subjectId: number }
     */
    '/getSubjectDetail': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'subjectId'),
        callback: req => {
            const { subjectId } = req.body;
            return getSubjectForEdit(subjectId);
        }
    },

    /**
     * 实时从 Bangumi 拉取并清洗单条条目数据（不入库，仅用于预览对比）
     * 请求体参数：{ bangumiId: number }
     */
    '/fetchBangumi': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'bangumiId'),
        callback: async req => {
            const bangumiId = req.body.bangumiId;
            const cleanedSubject = await fetchAndCleanBangumiSubject(bangumiId, { collectImage: false, useOriginImage: true, persistenceImage: false });
            const view = handleSubjectView(cleanedSubject);
            return {
                ...view,
                nsfw: cleanedSubject?.nsfw
            };
        }
    },

    /**
     * 从 Bangumi 拉取条目并更新指定字段到数据库
     * 请求体参数：{ bangumiId: number, updateProperties: string[] }
     */
    '/pullAndUpdateSubject': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'bangumiId') && checkBodyKeyNotEmptyArray(req, 'updateProperties'),
        callback: req => {
            const { bangumiId, updateProperties = [] } = req.body;
            const toUpdateProps = updateProperties.filter(p => SUPPORTED_SUBJECT_API_PULL_UPDATE_COLUMN.includes(p));
            __isEmptyArray(toUpdateProps) && __throwMessage('No supported update properties');
            return pullCleanedBangumiSubject(bangumiId, toUpdateProps);
        }
    },

    /**
     * 更新番剧条目的所属季节
     * 请求体参数：{ id: number, season: '2026-10' }
     */
    '/update.season': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'id') && checkBodyKeyMatch(req, 'season', [/[0-9]{4}-(01|04|07|10)/]),
        callback: req => {
            const { id, season } = req.body;
            return updateSubjectSeason(id, season);
        }
    },

    /**
     * 更新番剧条目前台隐藏/显示状态
     * 请求体参数：{ id: number, hide: 0|1 }
     */
    '/update.hide': {
        method: POST,
        preCheck: req => checkBodyKeysNotBlank(req, ['id', 'hide']),
        callback: req => {
            const { id, hide } = req.body;
            return updateSubjectHide(id, hide);
        }
    },

    /**
     * 更新番剧条目是否为泡面番
     * 请求体参数：{ id: number, short: 0|1 }
     */
    '/update.short': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'id') && checkBodyKeyMatch(req, 'short', [/[01]/]),
        callback: req => {
            const { id, short } = req.body;
            return updateSubjectIsShort(id, short);
        }
    },

    /**
     * 更新番剧条目是否已完结
     * 请求体参数：{ id: number, fin: 0|1 }
     */
    '/update.fin': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'id') && checkBodyKeyMatch(req, 'fin', [/[01]/]),
        callback: req => {
            const { id, fin } = req.body;
            return updateSubjectFin(id, fin);
        }
    },

    /**
     * 更新番剧条目限制级
     * 请求体参数：{ id: number, nsfw: 0|1 }
     */
    '/update.nsfw': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'id') && checkBodyKeyMatch(req, 'nsfw', [/[01]/]),
        callback: req => {
            const { id, nsfw } = req.body;
            return updateSubjectNsfw(id, nsfw);
        }
    },

    /**
     * 更新番剧条目多语言简介
     * 请求体参数：{ id: number, summaryMulti: object }
     */
    '/update.summaryMulti': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'id') && checkBodyKeysExists(req, ['summaryMulti']),
        callback: req => {
            const { id, summaryMulti } = req.body;
            return updateSubjectSummaryMulti(id, summaryMulti);
        }
    },

    /**
     * 更新番剧条目总剧集数
     * 请求体参数：{ id: number, totalEpisodes: number }
     */
    '/update.totalEpisodes': {
        method: POST,
        preCheck: req => checkBodyKeysNotBlank(req, ['id', 'totalEpisodes']),
        callback: req => {
            const { id, totalEpisodes } = req.body;
            return updateSubjectTotalEpisodes(id, totalEpisodes);
        }
    },

    /**
     * 从 Bangumi API 拉取、清洗并同步番剧数据到数据库
     * 请求体参数：{ season?: '2026-10', forceUpdate?: number, insertSubscribe?: number, updateProperties?: Array<string> }
     */
    "/pullSubjects": {
        method: POST,
        preCheck: req => checkBodyKeysExists(req, ['updateProperties'])
            && checkBodyKeyMatch(req, 'forceUpdate', [/^[01]$/])
            && checkBodyKeyMatch(req, 'insertSubscribe', [/^[01]$/])
            && checkBodyKeyMatch(req, 'season', [/^[0-9]{4}-(01|04|07|10)$/]),
        callback: (/** @type {ApiRequest} */ req) => {
            const { forceUpdate, updateProperties, insertSubscribe, season } = req.body;
            const options = {
                forceUpdate: Boolean(forceUpdate),
                insertSubscribe: Boolean(insertSubscribe)
            };
            if (options.forceUpdate) {
                const toUpdateProps = updateProperties.filter(p => SUPPORTED_SUBJECT_API_PULL_UPDATE_COLUMN.includes(p));
                __isEmptyArray(toUpdateProps) && __throwMessage('No supported update properties');
                options.updateProperties = toUpdateProps;
            }
            const [year, month] = season.split('-');
            const startDate = `${year}-${month}-01`;
            const [nextYear, nextMonth] = getNextSeason([year, month]);
            const endDate = `${nextYear}-${nextMonth}-01`;
            return pullAnimeSubjects([startDate, endDate], options);
        }
    }
});