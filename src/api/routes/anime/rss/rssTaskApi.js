import { allowLanCIDR as allowCIDR } from "#constants/allowHostsConst.js";
import apiMethodConst from "#constants/apiMethodConst.js";
import { checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank } from "#utils/preCheckUtil.js";
import {
    completeTask, deleteTask,
    pauseTask, queryTaskTorrentInfo,
    resumeTask, updateTaskStatus, addRssTaskFromWebhook,
    deleteTaskBatch, notifyTorrentComplete
} from "#modules/anime/service/rss/rssTaskService.js";
import { NEED_AUTH_CLIENT, needAuthSingleClient } from "#constants/authorizationConst.js";
import { defineRoutes } from "#utils/defineUtil.js";

const { POST } = apiMethodConst;
const needSecret = () => "mAou5820.anime.rssTask";

/**
 * RSS 种子下载任务与 qBittorrent 调度管理路由模块 (`/anime/rss/task/*`)
 */
export default defineRoutes({
    basePath: "/anime/rss/task",

    /**
     * 响应 Webhook 或手动添加一条 RSS 种子下载任务到 qBittorrent
     * 请求体参数：{ rssSubsId: number, rssResultId: number }
     */
    "/addTask": {
        method: POST,
        needAuth: needAuthSingleClient.ANIME,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeysNotBlank(req, ['rssSubsId', 'rssResultId']),
        callback: req => addRssTaskFromWebhook(req.body.rssSubsId, req.body.rssResultId)
    },

    /**
     * 轻量异步唤醒：接收 qBittorrent 下载完成通知，CAS 抢占后入队立即返回
     * 请求体参数：{ hash: string }
     */
    "/notifyComplete": {
        method: POST,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotBlank(req, 'hash'),
        callback: req => notifyTorrentComplete(req.body.hash)
    },

    /**
     * 接收下载器完成等状态流转回调（过渡期兼容旧脚本，支持 hash 或 uuid）
     * 请求体参数：{ hash?: string, uuid?: string, status: string }
     */
    "/updateTaskStatus": {
        method: POST,
        allowCIDR,
        needSecret,
        preCheck: req => {
            checkBodyKeyNotBlank(req, 'status');
            if (__isBlank(req.body?.hash) && __isBlank(req.body?.uuid)) {
                __throwMessage('Missing required field: hash or uuid.');
            }
        },
        callback: req => updateTaskStatus(req.body.hash || req.body.uuid, req.body.status)
    },

    /**
     * 批量查询种子在 qBittorrent 中的下载进度与实时状态
     * 请求体参数：{ taskIds: number[] }
     */
    "/taskInfo": {
        method: POST,
        needAuth: { clients: [NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.ANIME] },
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotEmptyArray(req, 'taskIds'),
        callback: req => queryTaskTorrentInfo(req.body.taskIds)
    },

    /**
     * 删除种子任务（清理 qBittorrent 任务及标签并删除记录）
     * 请求体参数：{ taskId: number }
     */
    "/deleteTask": {
        method: POST,
        needAuth: needAuthSingleClient.MANAGE,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => deleteTask(req.body.taskId)
    },

    /**
     * 批量删除种子任务（清理 qBittorrent 任务及标签并删除记录）
     * 请求体参数：{ taskIds: Array<number> }
     */
    "/deleteTaskBatch": {
        method: POST,
        needAuth: needAuthSingleClient.MANAGE,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotEmptyArray(req, 'taskIds'),
        callback: req => deleteTaskBatch(req.body.taskIds)
    },

    /**
     * 暂停指定的下载任务
     * 请求体参数：{ taskId: number }
     */
    "/pauseTask": {
        method: POST,
        needAuth: needAuthSingleClient.MANAGE,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => pauseTask(req.body.taskId)
    },

    /**
     * 恢复指定的下载任务
     * 请求体参数：{ taskId: number }
     */
    "/resumeTask": {
        method: POST,
        needAuth: needAuthSingleClient.MANAGE,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => resumeTask(req.body.taskId)
    },

    /**
     * 手动将部分完成的任务标记为全部完成并清理种子
     * 请求体参数：{ taskId: number }
     */
    "/completeTask": {
        method: POST,
        needAuth: needAuthSingleClient.MANAGE,
        allowCIDR,
        needSecret,
        preCheck: req => checkBodyKeyNotBlank(req, 'taskId'),
        callback: req => completeTask(req.body.taskId)
    }
});