import { checkHeaderInside } from '#utils/preCheckUtil.js';
import { NEED_AUTH_CLIENT } from '#constants/authorizationConst.js';
import { CLIENT_REQUIRED_PERMISSIONS, PERMISSION } from '#modules/account/constants/permissionConst.js';
import { hasAllPermissions } from '#modules/account/utils/rbacUtil.js';
import { assertValidPermissions } from '#modules/account/utils/authPolicyUtil.js';
import { resolveRequestActor } from '#api/core/authEngine.js';
import { MEDIA_CATEGORY_TYPE } from '#modules/media/constants/mediaConst.js';
import playlistsRep from '#modules/media/repository/playlistsRep.js';
import videosRep from '#modules/media/repository/videosRep.js';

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
    return parseInt(req?.headers?.['inside']) === 1;
}

/**
 * 供 conditionalPermissions 使用的条件权限规则：
 * 当请求头 `inside === 1` 时追加校验 `PERMISSION.MEDIA_INSIDE`（否则 403）
 * @type {Readonly<import('#types/routeTypes.d.ts').ApiConditionalPermission>}
 */
export const insideConditionalPermission = Object.freeze({
    when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1,
    permissions: Object.freeze([PERMISSION.MEDIA_INSIDE])
});

/**
 * 构造仅在私密主题请求 (`inside === 1`) 时触发强制鉴权与 `media:inside` 权限校验的 `needAuth` 配置对象
 * 普通主题 (`inside !== 1`) 免登录放行（同时按 optional 模式尝试解析已登录用户填充 req.actor），
 * 私密主题强制校验指定客户端登录态、账号启用态与 `PERMISSION.MEDIA_INSIDE` 权限（缺权返回 403）
 * @param {readonly string[]} [clients] - 允许访问的客户端白名单，默认同时允许 MEDIA 与 MANAGE
 * @param {string | readonly string[]} [extraPermissions] - 私密主题下额外叠加的细粒度权限点
 * @returns {Readonly<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>}
 */
export function needAuthWhenInside(clients = DEFAULT_INSIDE_AUTH_CLIENTS, extraPermissions = undefined) {
    const perms = extraPermissions
        ? assertValidPermissions([PERMISSION.MEDIA_INSIDE, ...(Array.isArray(extraPermissions) ? extraPermissions : [extraPermissions])], 'needAuthWhenInside')
        : Object.freeze([PERMISSION.MEDIA_INSIDE]);
    return Object.freeze({
        mode: 'required',
        clients: Object.freeze([...clients]),
        permissions: perms,
        when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1,
        optionalWhenSkipped: true
    });
}

async function assertInsideActorAccess(req, allowedClients) {
    const actor = req?.actor || await resolveRequestActor(req, { optional: true });
    if (req && !req.actor) {
        req.actor = actor;
    }

    actor.assertAuthenticated('Permission denied.');
    actor.assertClient(allowedClients, 'Permission denied.');

    const clientBaselinePerms = CLIENT_REQUIRED_PERMISSIONS[actor.clientId];
    if (clientBaselinePerms && !hasAllPermissions(actor.permissions, clientBaselinePerms)) {
        __throwMessage('Forbidden: insufficient permissions.', -403, 403);
    }

    actor.assertCan(PERMISSION.MEDIA_INSIDE, 'Forbidden: insufficient permissions.');

    if (req && actor.userInfo) {
        req.userInfo = { ...actor.userInfo };
    }
}

/**
 * 按视频所属分类的隔离类型执行资源级纵深鉴权（BOLA）：
 * - 普通分类视频 (`categories.type === 0`) 或视频不存在：直接放行（不影响游客播放普通视频）
 * - 私密分类视频 (`categories.type === 1`)：基于统一 `req.actor`（实时 RBAC）强制校验登录态(401)、
 *   客户端白名单(401)、特权客户端基线权限(403)及 `PERMISSION.MEDIA_INSIDE`(403)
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
    await assertInsideActorAccess(req, allowedClients);
}

/**
 * 按播单所属分类的隔离类型执行资源级纵深鉴权（BOLA）：
 * - 普通分类播单 (`categories.type === 0`) 或播单不存在：直接放行
 * - 私密分类播单 (`categories.type === 1`)：强制校验登录态(401)、客户端白名单(401)、
 *   特权客户端基线权限(403)及 `PERMISSION.MEDIA_INSIDE`(403)
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req - Express 请求对象
 * @param {number|string} playlistId - 播单 ID
 * @param {readonly string[]} [allowedClients] - 允许访问的客户端白名单
 * @returns {Promise<void>}
 */
export async function ensurePlaylistAccess(req, playlistId, allowedClients = DEFAULT_INSIDE_AUTH_CLIENTS) {
    if (__isBlank(playlistId)) return;
    const row = await playlistsRep.selectCategoryTypeByPlaylistId(playlistId);
    if (!row || row.type !== MEDIA_CATEGORY_TYPE.INSIDE) {
        return;
    }
    await assertInsideActorAccess(req, allowedClients);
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
