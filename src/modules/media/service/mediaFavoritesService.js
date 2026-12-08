import { FAVORITES_TARGET_TYPE } from "../constants/favoritesConst.js";
import favoritesRep from "../repository/favoritesRep.js";

const MAX_FAVORITES_PAGE_SIZE = 120;
const DEFAULT_FAVORITES_PAGE_SIZE = 12;

/**
 * 根据收藏类型获取当前用户的收藏列表（创作者或视频）
 * - 不传 pagination（或 pageNum 与 pageSize 均未传）时，向后兼容返回完整数组；
 * - 传入 pageNum 或 pageSize 时，返回统一分页结构 `{ total, pageNum, pageSize, record }`。
 * @param {number} userId - 用户 ID
 * @param {string} favoritesType - 收藏目标类型 ('1': AUTHOR, '2': VIDEO)
 * @param {boolean} [isInside=false] - 是否包含/仅限内部私密分类
 * @param {{ pageNum?: number, pageSize?: number }|null} [pagination=null] - 可选分页参数
 * @returns {Promise<any[]|{ total: number, pageNum: number, pageSize: number, record: any[] }|null>}
 */
export async function getUserFavorites(userId, favoritesType, isInside, pagination = null) {
    const isAuthor = FAVORITES_TARGET_TYPE.AUTHOR === favoritesType;
    const isVideo = FAVORITES_TARGET_TYPE.VIDEO === favoritesType;
    if (!isAuthor && !isVideo) {
        return null;
    }

    const hasPagination = Boolean(
        pagination
        && (
            (pagination.pageNum !== undefined && pagination.pageNum !== null && pagination.pageNum !== '')
            || (pagination.pageSize !== undefined && pagination.pageSize !== null && pagination.pageSize !== '')
        )
    );

    if (!hasPagination) {
        return isAuthor
            ? favoritesRep.selectAuthorFavorites(userId, isInside).then(({ data }) => data)
            : favoritesRep.selectVideoFavorites(userId, isInside).then(({ data }) => data);
    }

    const safePageNum = Math.max(1, Number.parseInt(pagination.pageNum, 10) || 1);
    const safePageSize = Math.min(
        MAX_FAVORITES_PAGE_SIZE,
        Math.max(1, Number.parseInt(pagination.pageSize, 10) || DEFAULT_FAVORITES_PAGE_SIZE)
    );
    const offset = (safePageNum - 1) * safePageSize;

    const [total, listRes] = isAuthor
        ? await Promise.all([
            favoritesRep.countAuthorFavorites(userId, isInside),
            favoritesRep.selectAuthorFavorites(userId, isInside, { limit: safePageSize, offset })
        ])
        : await Promise.all([
            favoritesRep.countVideoFavorites(userId, isInside),
            favoritesRep.selectVideoFavorites(userId, isInside, { limit: safePageSize, offset })
        ]);

    return {
        total,
        pageNum: safePageNum,
        pageSize: safePageSize,
        record: listRes?.data || []
    };
}

/**
 * 添加一条用户媒体收藏（创作者或视频）
 * @param {number} userId - 用户 ID
 * @param {string} targetType - 目标类型 ('1' 或 '2')
 * @param {number} targetId - 目标主键 ID (创作者 ID 或 视频 ID)
 * @returns {Promise<ExecResult>}
 */
export async function addUserFavorites(userId, targetType, targetId) {
    return favoritesRep.insertOne(userId, targetType, targetId);
}

/**
 * 取消/删除一条用户媒体收藏
 * @param {number} userId - 用户 ID
 * @param {string} targetType - 目标类型 ('1' 或 '2')
 * @param {number} targetId - 目标主键 ID
 * @returns {Promise<ExecResult>}
 */
export async function removeUserFavorites(userId, targetType, targetId) {
    return favoritesRep.deleteOne(userId, targetType, targetId);
}

/**
 * 批量检查用户对多个目标的收藏状态
 * @param {number} userId - 用户 ID
 * @param {Array<{ targetId: number, targetType: string }>} payload - 待检查的目标列表
 * @returns {Promise<Array<{ targetType: string, targetId: number }>>} 已收藏的目标列表
 */
export async function checkFavorites(userId, payload) {
    const result = [];
    for (const { targetId, targetType } of payload) {
        const b = await favoritesRep.checkFavorites(userId, targetType, targetId);
        b && result.push({ targetType, targetId });
    }
    return result;
}