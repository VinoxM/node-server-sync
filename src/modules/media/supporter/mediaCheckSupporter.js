import { checkHeaderInside } from "#utils/preCheckUtil.js";
import { NEED_AUTH_CLIENT } from "#constants/authorizationConst.js";
import { decodeAuthorization } from "#modules/authorization/authorizationService.js";
import { MEDIA_CATEGORY_TYPE } from "#modules/media/constants/mediaConst.js";
import videosRep from "#modules/media/repository/videosRep.js";

/**
 * 媒体模块通信校验辅助器定义
 * @typedef {Object} MediaCheckSupporter
 * @property {() => string} needSecret - 获取当前模块对应的外部通用通信秘钥
 * @property {(req: import('express').Request) => boolean} checkInsideSecret - 根据请求头 `inside` 标识校验外部或内部通信秘钥
 */

/**
 * 媒体模块通信秘钥常量字典（区分后台管理/前台展示及外部/内部请求）
 * @readonly
 * @enum {string}
 */
const MEDIA_SECRET = Object.freeze({
    MANAGEMENT: 'mAou5820.media.management',
    MANAGEMENT_INSIDE: 'mAou5820.media.management-inside',
    DISPLAY: 'mAou5820.media.display',
    DISPLAY_INSIDE: 'mAou5820.media.display-inside'
});

/** 默认允许访问私密媒体资源的客户端白名单 */
const DEFAULT_INSIDE_AUTH_CLIENTS = Object.freeze([NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE]);

/**
 * 判断当前请求是否为内部访问请求（请求头 `inside` 为 `1`）
 * @param {import('express').Request} req - Express 请求对象
 * @returns {boolean} 是否为内部请求
 */
export function isInsideRequest(req) {
    return parseInt(req.headers['inside']) === 1;
}

/**
 * 构造仅在私密主题请求 (`inside === 1`) 时触发鉴权的 `needAuth` 配置对象
 * 普通主题 (`inside !== 1`) 免登录放行，私密主题强制校验指定客户端的登录态
 * @param {string[]} [clients] - 允许访问的客户端白名单，默认同时允许 MEDIA 与 MANAGE
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function needAuthWhenInside(clients = DEFAULT_INSIDE_AUTH_CLIENTS) {
    return Object.freeze({
        clients: Object.freeze([...clients]),
        when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1
    });
}

/**
 * 按视频所属分类的隔离类型执行资源级纵深鉴权：
 * - 普通分类视频 (`categories.type === 0`) 或视频不存在：直接放行（不影响游客播放普通视频）
 * - 私密分类视频 (`categories.type === 1`)：要求请求携带有效登录态且客户端在白名单内，否则抛出 401
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req - Express 请求对象
 * @param {number|string} videoId - 视频 ID
 * @param {readonly string[]} [allowedClients] - 允许访问的客户端白名单
 * @returns {Promise<void>}
 */
export async function ensureVideoAccess(req, videoId, allowedClients = DEFAULT_INSIDE_AUTH_CLIENTS) {
    if (__isBlank(videoId)) return;
    const row = await videosRep.selectCategoryTypeByVideoId(videoId);
    if (!row || row.type !== MEDIA_CATEGORY_TYPE.INSIDE) {
        return;
    }
    const userInfo = await decodeAuthorization(req);
    if (!userInfo || (__isNotEmptyArray(allowedClients) && !allowedClients.includes(userInfo.clientId))) {
        __throwMessage('Permission denied.', -401, 401);
    }
    req.userInfo = userInfo;
}

/**
 * 媒体后台管理模块 (`/media/manage/*`) 通信秘钥与内部请求校验辅助器
 * @type {Readonly<MediaCheckSupporter>}
 */
export const managementSupporter = Object.freeze({
    needSecret: () => MEDIA_SECRET.MANAGEMENT,
    checkInsideSecret: (req) => checkHeaderInside(req, MEDIA_SECRET.MANAGEMENT, MEDIA_SECRET.MANAGEMENT_INSIDE)
});

/**
 * 媒体前台展示模块 (`/media/display/*`) 通信秘钥与内部请求校验辅助器
 * @type {Readonly<MediaCheckSupporter>}
 */
export const displaySupporter = Object.freeze({
    needSecret: () => MEDIA_SECRET.DISPLAY,
    checkInsideSecret: (req) => checkHeaderInside(req, MEDIA_SECRET.DISPLAY, MEDIA_SECRET.DISPLAY_INSIDE)
});
