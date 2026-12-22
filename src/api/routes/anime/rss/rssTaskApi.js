import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import {
    completeTask, deleteTask,
    pauseTask, queryTaskTorrentInfo,
    resumeTask, addRssTaskFromWebhook,
    deleteTaskBatch, notifyTorrentComplete,
    retryTask
} from '#modules/anime/service/rss/rssTaskService.js';
import { NEED_AUTH_CLIENT } from '#constants/authorizationConst.js';
import { defineRoutes } from '#utils/defineUtil.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authAuthenticated, authManage, authService } from '#modules/account/utils/authPolicyUtil.js';

const { POST } = apiMethodConst;
const needSecret = () => 'mAou5820.anime.rssTask';

const needAnimeOrManageAuth = authAuthenticated([NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.ANIME], {
    conditionalPermissions: [
        {
            when: ({ actor }) => actor.clientId === NEED_AUTH_CLIENT.MANAGE,
            permissions: [PERMISSION.ANIME_MANAGE]
        }
    ]
});

/**
 * RSS 种子下载任务与 qBittorrent 调度管理路由模块 (`/anime/rss/task/*`)
 */
export default defineRoutes({
    basePath: '/anime/rss/task',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.ANIME_MANAGE)
    },

    /**
     * 响应 Webhook 或手动添加一条 RSS 种子下载任务到 qBittorrent（双端共享：MANAGE 端需 ANIME_MANAGE，ANIME 端普通用户可用）
     * 请求体参数：{ rssSubsId: number, rssResultId: number }
     */
    '/addTask': {
        method: POST,
        needAuth: needAnimeOrManageAuth,
        preCheck: req => checkBodyKeysNotBlank(req, ['rssSubsId', 'rssResultId']),
        callback: req => addRssTaskFromWebhook(req.body.rssSubsId, req.body.rssResultId)
    },

    /**
     * 轻量异步唤醒：接收 qBittorrent 下载完成通知，CAS 抢占后入队立即返回
     * 请求体参数：{ hash: string }
     */
    '/notifyComplete': {
        method: POST,
        needAuth: authService('anime-downloader'),
        preCheck: req => checkBodyKeyNotBlank(req, 'hash'),
        callback: req => notifyTorrentComplete(req.body.hash)
    },

    /**
     * 批量查询种子在 qBittorrent 中的下载进度与实时状态（双端共享：MANAGE 端需 ANIME_MANAGE，ANIME 端普通用户可读）
     * 请求体参数：{ taskIds: number[] }
     */
    '/taskInfo': {
        method: POST,
        needAuth: needAnimeOrManageAuth,
        preCheck: req => checkBodyKeyNotEmptyArray(req, 'taskIds'),
        callback: req => queryTaskTorrentInfo(req.body.taskIds)
    },

    /**
     * 删除种子任务（清理 qBittorrent 任务及标签并删除记录）
     * 请求体参数：{ taskId: number }
     */
    '/deleteTask': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => deleteTask(req.body.taskId)
    },

    /**
     * 批量删除种子任务（清理 qBittorrent 任务及标签并删除记录）
     * 请求体参数：{ taskIds: Array<number> }
     */
    '/deleteTaskBatch': {
        method: POST,
        preCheck: req => checkBodyKeyNotEmptyArray(req, 'taskIds'),
        callback: req => deleteTaskBatch(req.body.taskIds)
    },

    /**
     * 暂停指定的下载任务
     * 请求体参数：{ taskId: number }
     */
    '/pauseTask': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => pauseTask(req.body.taskId)
    },

    /**
     * 恢复指定的下载任务
     * 请求体参数：{ taskId: number }
     */
    '/resumeTask': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => resumeTask(req.body.taskId)
    },

    /**
     * 重试失败或解析失败的下载任务（自动反查接管 qBittorrent 已有种子或重新投递解析）
     * 请求体参数：{ taskId: number }
     */
    '/retryTask': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => retryTask(req.body.taskId)
    },

    /**
     * 手动将部分完成的任务标记为全部完成并清理种子
     * 请求体参数：{ taskId: number }
     */
    '/completeTask': {
        method: POST,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => completeTask(req.body.taskId)
    }
});
