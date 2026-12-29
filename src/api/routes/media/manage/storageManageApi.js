import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import {
    checkBodyKeyNotBlank, checkBodyKeyNotEmptyArray, checkBodyKeysNotBlank
} from '#utils/preCheckUtil.js';
import {
    createMinioManually, deleteVideoMinio, retryMinio,
    searchMinio, updateMinioOriginUri, updateMinioTitleAndSort
} from '#modules/media/service/mediaMinioService.js';
import { getTaskInfoAndDownloadStatus, removeTask } from '#modules/media/service/mediaTaskService.js';
import { selectPendingRetryMinioIds } from '#modules/media/service/minio/mediaMinioStateService.js';
import videosRep from '#modules/media/repository/videosRep.js';
import videoMinioRep from '#modules/media/repository/videoMinioRep.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT } from '#constants/authorizationConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage, authOptional } from '#modules/account/utils/authPolicyUtil.js';
import { ensureVideoAccess, managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const needAuth = authManage(PERMISSION.MEDIA_MANAGE);
const optionalManageAuth = authOptional({ clients: [NEED_AUTH_CLIENT.MANAGE] });
const { needSecret } = managementSupporter;

/**
 * 媒体后台对象存储 MinIO 管理路由模块 (`/media/manage/storage/*`)
 */
export default defineRoutes({
    basePath: '/media/manage/storage',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth
    },

    /**
     * 查询指定视频关联的全部 MinIO 资源及任务详情
     * 请求体参数：{ videoId: number }
     * 普通视频支持内网免登预览；私密视频强制校验 MANAGE + MEDIA_INSIDE（BOLA）
     */
    '/getInfo': {
        method: POST,
        needAuth: optionalManageAuth,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'videoId'),
        callback: async (/** @type {ApiRequest} */ req) => {
            await ensureVideoAccess(req, req.body['videoId'], [NEED_AUTH_CLIENT.MANAGE]);
            return searchMinio(req.body['videoId']);
        }
    },

    /**
     * 手动创建单条 MinIO 存储任务并上传
     * 请求体参数：MediaMinioCreateOptions
     */
    '/create': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['videoId', 'type', 'uri']),
        callback: (/** @type {ApiRequest} */ req) => createMinioManually(req.body)
    },

    /**
     * 更新失败 MinIO 任务的源 URI
     * 请求体参数：{ id: number, uri: string }
     */
    '/updateOriginUri': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['id', 'uri']),
        callback: (/** @type {ApiRequest} */ req) => updateMinioOriginUri(req.body['id'], req.body['uri'])
    },

    /**
     * 删除指定 MinIO 存储资源
     * 请求体参数：{ id: number }
     */
    '/delete': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => deleteVideoMinio(req.body['id'])
    },

    /**
     * 重试执行失败的 MinIO 资源抓取或上传
     * 请求体参数：{ id: number }
     */
    '/retryIngest': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => retryMinio(req.body['id'])
    },

    /**
     * 修改 MinIO 资源标题或排序权重
     * 请求体参数：{ id: number, title?: string, sort?: number }
     */
    '/updateTitleOrSort': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (/** @type {ApiRequest} */ req) => updateMinioTitleAndSort(req.body)
    },

    /**
     * 复合轮询多任务与视频 MinIO 资源实时状态
     * 请求体参数：{ videoId: number, taskIds?: number[], sourceIds?: number[] }
     * 普通视频支持内网免登预览；私密视频强制校验 MANAGE + MEDIA_INSIDE（BOLA）
     */
    '/multiStatus': {
        method: POST,
        needAuth: optionalManageAuth,
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        preCheck: (/** @type {ApiRequest} */ req) => {
            checkBodyKeyNotBlank(req, 'videoId');
            try {
                checkBodyKeyNotEmptyArray(req, 'taskIds');
            } catch (error) {
                checkBodyKeyNotEmptyArray(req, 'sourceIds');
            }
        },
        callback: async (/** @type {ApiRequest} */ req) => {
            const { videoId, taskIds = [], sourceIds = [] } = req.body;
            await ensureVideoAccess(req, videoId, [NEED_AUTH_CLIENT.MANAGE]);
            const result = { tasks: {}, sources: {}, videoStatus: null, videoTotalSize: null };
            const pendingRetryIds = await selectPendingRetryMinioIds(sourceIds);
            await Promise.all([
                videosRep.selectOne(videoId).then(video => { result.videoStatus = video?.status ?? null; result.videoTotalSize = video?.totalSize ?? null; }),
                videoMinioRep.selectByMinioIds(sourceIds).then(({ data }) => data?.forEach(d => result.sources[d.id] = {
                    status: d.status,
                    size: d.objectSize,
                    retrying: pendingRetryIds.has(Number(d.id))
                })),
                getTaskInfoAndDownloadStatus(taskIds).then(r => result.tasks = r)
            ]);
            return result;
        }
    },

    /**
     * 移除指定的 Aria2 离线下载任务
     * 请求体参数：{ taskId: number }
     */
    '/deleteTask': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, 'taskId'),
        callback: (/** @type {ApiRequest} */ req) => removeTask(req.body['taskId'])
    }
});
