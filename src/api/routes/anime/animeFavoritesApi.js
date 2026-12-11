import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { authAuthenticated } from '#modules/account/utils/authPolicyUtil.js';
import { addUserFavorite, filterUserRssFavoritesWithUid, removeUserFavorite } from '#modules/anime/service/rssFavoritesService.js';

const { POST } = apiMethodConst;

/** 获取番剧 RSS 收藏路由通信秘钥 */
const needSecret = () => 'mAou5820.anime.favorites';

/**
 * 番剧 RSS 订阅收藏管理路由模块 (`/anime/favorites/*`)
 */
export default defineRoutes({
    basePath: '/anime/favorites',
    defaults: {
        needSecret,
        needAuth: authAuthenticated([NEED_AUTH_CLIENT.ANIME])
    },

    /**
     * 获取当前登录用户的 RSS 订阅收藏 ID 列表
     * 请求体参数：{ subsIds?: Array<number> } (可选筛选列表)
     * 响应：收藏的 RSS 订阅 ID 数组
     */
    '/getUserSubscriptions': {
        method: POST,
        callback: async (/** @type {ApiRequest} */ req) => {
            const subsIds = req.body['subsIds'];
            const uid = req.actor?.uid ?? req.userInfo?.id;
            return filterUserRssFavoritesWithUid(uid, subsIds).then((data) => Array.from(data).map((d) => d.rssSubscribeId));
        }
    },

    /**
     * 添加一条 RSS 订阅收藏
     * 请求体参数：{ rssSubsId: number }
     */
    '/userSubscription/add': {
        method: POST,
        preCheck: (req) => checkBodyKeysNotBlank(req, ['rssSubsId']),
        callback: (/** @type {ApiRequest} */ req) => {
            const { rssSubsId } = req.body;
            const uid = req.actor?.uid ?? req.userInfo?.id;
            if (Number.isInteger(uid) && Number.isInteger(rssSubsId)) {
                return addUserFavorite(uid, rssSubsId);
            }
            __throwMessage('Unsupported parameter type.', -1, 400);
        }
    },

    /**
     * 取消/删除一条 RSS 订阅收藏
     * 请求体参数：{ rssSubsId: number }
     */
    '/userSubscription/del': {
        method: POST,
        preCheck: (req) => checkBodyKeysNotBlank(req, ['rssSubsId']),
        callback: (/** @type {ApiRequest} */ req) => {
            const { rssSubsId } = req.body;
            const uid = req.actor?.uid ?? req.userInfo?.id;
            if (Number.isInteger(uid) && Number.isInteger(rssSubsId)) {
                return removeUserFavorite(uid, rssSubsId);
            }
            __throwMessage('Unsupported parameter type.', -1, 400);
        }
    }
});
