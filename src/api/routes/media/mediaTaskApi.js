import { defineRoutes } from '#utils/defineUtil.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { MEDIA_ARIA2_TASK_STATUS } from '#modules/media/constants/mediaConst.js';
import { updateMinioStatus } from '#modules/media/service/mediaMinioService.js';
import { pauseOrResumeTask, updateTaskStatus } from '#modules/media/service/mediaTaskService.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage, authService } from '#modules/account/utils/authPolicyUtil.js';

const { POST } = apiMethodConst;

/** 获取媒体任务调度模块通信秘钥 */
const needSecret = () => 'mAou5820.media.task';

/**
 * 媒体后台下载任务与存储状态机回调路由模块 (`/media/task/*`)
 */
export default defineRoutes({
    basePath: '/media/task',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authService('media-downloader')
    },

    /**
     * Aria2 任务开始下载轻量唤醒端点（过渡期兼容旧脚本，主链路已由 Aria2Socket 事件 + downloadSync 接管）
     * 请求体参数：{ gid: string }
     */
    '/onDownloadStart': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['gid']),
        callback: (/** @type {ApiRequest} */ req) => updateTaskStatus(req.body['gid'], MEDIA_ARIA2_TASK_STATUS.DOWNLOADING)
    },

    /**
     * Aria2 任务下载完成/失败轻量唤醒端点（CAS 幂等入队并立即返回，不再交由外部脚本上传）
     * 请求体参数：{ gid: string, status: number }
     */
    '/onDownloadComplete': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['gid', 'status']),
        callback: (/** @type {ApiRequest} */ req) => updateTaskStatus(req.body['gid'], req.body['status'])
    },

    /**
     * 手动更新 MinIO 对象存储任务状态
     * 请求体参数：{ id: number, status: number }
     */
    '/updateStorageStatus': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['id', 'status']),
        callback: (/** @type {ApiRequest} */ req) => updateMinioStatus(req.body['id'], req.body['status'])
    },

    /**
     * 暂停或恢复指定的 Aria2 任务
     * 请求体参数：{ gid: string, operator: 'pause'|'resume' }
     */
    '/toggleAria2Task': {
        method: POST,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['gid', 'operator']),
        callback: (/** @type {ApiRequest} */ req) => pauseOrResumeTask(req.body['gid'], req.body['operator'])
    }
});
