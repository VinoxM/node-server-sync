import { checkHeaderInside } from "#utils/preCheckUtil.js";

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

/**
 * 判断当前请求是否为内部访问请求（请求头 `inside` 为 `1`）
 * @param {import('express').Request} req - Express 请求对象
 * @returns {boolean} 是否为内部请求
 */
export function isInsideRequest(req) {
    return parseInt(req.headers['inside']) === 1;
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
