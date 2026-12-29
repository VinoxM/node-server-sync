import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { MAGIC_BOOK_ALL_CLIENTS } from '#common/constants/authorizationConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authPermission } from '#modules/account/utils/authPolicyUtil.js';
import todoService from '#modules/magicBook/service/todoService.js';
import { getRequestRealIp } from '#utils/requestUtil.js';

const { POST } = apiMethodConst;
const needSecret = () => 'mAou5820.magic-book';

/**
 * Magic Book 轻量云端待办页签专属路由模块 (`/magic-book/todo/*`)
 */
export default defineRoutes({
    basePath: '/magic-book/todo',
    defaults: {
        needSecret
    },

    /**
     * 全量基线快照拉取 (Keyset 分页，供首次登录或游标过期自愈)
     * 请求体参数：{ limit?: number, item_cursor?: string, include_tabs?: boolean }
     */
    '/snapshot': {
        method: POST,
        needAuth: authPermission(MAGIC_BOOK_ALL_CLIENTS, PERMISSION.TODO_READ),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            return todoService.getTodoSnapshot(uid, req.body);
        }
    },

    /**
     * 访客转正 / 批量导入（单批 tabs + items ≤ 200，原子写入快照与 changelog）
     * 请求体参数：{ device_id: string, tabs?: Array<object>, items?: Array<object> }
     */
    '/import': {
        method: POST,
        needAuth: authPermission(MAGIC_BOOK_ALL_CLIENTS, PERMISSION.TODO_WRITE),
        preCheck: req => checkBodyKeysNotBlank(req, ['device_id']),
        callback: async (/** @type {ApiRequest} */ req) => {
            const uid = req.userInfo?.id;
            const deviceId = req.body.device_id || req.body.deviceId;
            return todoService.importTodoBatch(uid, deviceId, req.body, {
                touchMeta: {
                    clientId: req.userInfo?.clientId || null,
                    loginIp: getRequestRealIp(req)
                }
            });
        }
    }
});
