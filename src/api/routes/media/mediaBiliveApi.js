import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyMatch, checkBodyKeysExists, checkBodyKeysNotBlank } from '#utils/preCheckUtil.js';
import { saveWebhookEvent } from '#modules/media/service/mediaBiliveRecordService.js';
import {
    closeReadyToEndStream, deleteStream, getBiliveRecordTags,
    getStreamEndedRecordEventData, initStreamVideo, searchStream,
    stopAutoSync, syncStreamToMediaStorage
} from '#modules/media/service/bilive/biliveStreamService.js';
import { deleteFile, getFilesByStreamId, removeFileByFileId, uploadFileToMediaByFileId } from '#modules/media/service/bilive/biliveFileService.js';
import { biliveRecordApi } from '#modules/media/service/bilive/biliveApiService.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage, authService } from '#modules/account/utils/authPolicyUtil.js';

const { POST } = apiMethodConst;
const needAuth = authManage(PERMISSION.MEDIA_MANAGE);

/** 获取 B站直播录制模块通信秘钥 */
const needSecret = () => 'mAou5820.media.bilive-record';

const OBJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const checkObjectId = (/** @type {ApiRequest} */ req) => {
    checkBodyKeysNotBlank(req, ['objectId']);
    checkBodyKeyMatch(req, 'objectId', [OBJECT_ID_PATTERN]);
};

const checkAutoRecord = (/** @type {ApiRequest} */ req) => {
    checkBodyKeysExists(req, ['autoRecord']);
    if (typeof req.body['autoRecord'] !== 'boolean') {
        __throwMessage('autoRecord must be a boolean.', -3, 400);
    }
};

const checkRoomId = (/** @type {ApiRequest} */ req) => {
    checkBodyKeysExists(req, ['roomId']);
    if (!Number.isInteger(req.body['roomId']) || req.body['roomId'] <= 0) {
        __throwMessage('roomId must be a positive integer.', -3, 400);
    }
};

const resolveOperator = (/** @type {ApiRequest} */ req) => req.actor?.uid ?? req.userInfo?.id ?? '-';

/**
 * B站直播录制与推流管理路由模块 (`/media/bilive/*`)
 */
export default defineRoutes({
    basePath: '/media/bilive',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth
    },

    /**
     * 接收录制器 Webhook 事件回调端点
     */
    '/record/webhook': {
        method: POST,
        ignoreSecret: true,
        needAuth: authService('bilive-webhook'),
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['EventType', 'EventId', 'EventTimestamp']),
        callback: (/** @type {ApiRequest} */ req) => saveWebhookEvent(req.body)
    },

    /**
     * 查询录制器监控的全部直播间列表 (代理远程 Basic 接口)
     */
    '/record/api/room': {
        method: POST,
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        callback: () => biliveRecordApi.getAllRooms()
    },

    /**
     * 查询录制切片文件信息
     * 请求体参数：{ filePath: string }
     */
    '/record/api/file': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['filePath']),
        callback: (/** @type {ApiRequest} */ req) => biliveRecordApi.getFilesInfo(req.body['filePath'])
    },

    /**
     * 分页检索直播流历史记录
     * 请求体参数：{ roomId?: string|number, hostName?: string, pageSize: number, pageNum: number }
     */
    '/record/searchStream': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['pageSize', 'pageNum']),
        callback: (/** @type {ApiRequest} */ req) => searchStream(req.body['roomId'], req.body['hostName'], req.body['pageSize'], req.body['pageNum'])
    },

    /**
     * 获取关播事件原始详细数据
     * 请求体参数：{ streamId: number }
     */
    '/record/getStreamEndedEventData': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => getStreamEndedRecordEventData(req.body['streamId'])
    },

    /**
     * 获取录制分类下的常用标签及使用频次
     */
    '/record/getBiliveRecordTags': {
        method: POST,
        callback: () => getBiliveRecordTags()
    },

    /**
     * 将直播流初始化为一条媒体视频记录
     * 请求体参数：{ streamId: number, tags?: string[] }
     */
    '/record/initStreamVideo': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => initStreamVideo(req.body['streamId'], req.body['tags'])
    },

    /**
     * 删除指定的直播推流记录
     * 请求体参数：{ streamId: number }
     */
    '/record/deleteStream': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => deleteStream(req.body['streamId'])
    },

    /**
     * 获取指定直播流下的全部切片文件列表
     * 请求体参数：{ streamId: number }
     */
    '/record/getStreamFiles': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => getFilesByStreamId(req.body['streamId'])
    },

    /**
     * 将单个切片文件上传同步至媒体对象存储 (MinIO)
     * 请求体参数：{ fileId: number }
     */
    '/record/uploadFileToMedia': {
        method: POST,
        maybeStream: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['fileId']),
        callback: (/** @type {ApiRequest} */ req) => uploadFileToMediaByFileId(req.body['fileId'])
    },

    /**
     * 移除切片对应的本地物理文件
     * 请求体参数：{ fileId: number }
     */
    '/record/deletePhysicFile': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['fileId']),
        callback: (/** @type {ApiRequest} */ req) => removeFileByFileId(req.body['fileId'], true)
    },

    /**
     * 物理删除已标记为 REMOVED 的切片记录
     * 请求体参数：{ fileId: number }
     */
    '/record/deleteFile': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['fileId']),
        callback: (/** @type {ApiRequest} */ req) => deleteFile(req.body['fileId'], true)
    },

    /**
     * 将准备下播状态的直播流手动置为关播
     * 请求体参数：{ streamId: number }
     */
    '/record/closeReadyToEndStream': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => closeReadyToEndStream(req.body['streamId'])
    },

    /**
     * 手动触发指定直播流全量切片的自动同步与上传流
     * 请求体参数：{ streamId: number }
     */
    '/record/autoSyncStream': {
        method: POST,
        maybeStream: true,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => syncStreamToMediaStorage(req.body['streamId'])
    },

    /**
     * 手动停止某条直播流的自动同步
     * 请求体参数：{ streamId: number }
     */
    '/record/stopAutoSync': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeysNotBlank(req, ['streamId']),
        callback: (/** @type {ApiRequest} */ req) => stopAutoSync(req.body['streamId'])
    },

    /**
     * 手动开始录制指定直播间
     * 请求体参数：{ objectId: string }
     */
    '/record/room/start': {
        method: POST,
        preCheck: checkObjectId,
        callback: (/** @type {ApiRequest} */ req) => {
            const objectId = req.body['objectId'];
            __log.info(`[Bilive Room Control] Start recording. objectId=${objectId}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.startRoomRecord(objectId);
        }
    },

    /**
     * 停止指定直播间的录制
     * 请求体参数：{ objectId: string }
     */
    '/record/room/stop': {
        method: POST,
        preCheck: checkObjectId,
        callback: (/** @type {ApiRequest} */ req) => {
            const objectId = req.body['objectId'];
            __log.info(`[Bilive Room Control] Stop recording. objectId=${objectId}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.stopRoomRecord(objectId);
        }
    },

    /**
     * 手动分段当前录制文件
     * 请求体参数：{ objectId: string }
     */
    '/record/room/split': {
        method: POST,
        preCheck: checkObjectId,
        callback: (/** @type {ApiRequest} */ req) => {
            const objectId = req.body['objectId'];
            __log.info(`[Bilive Room Control] Split recording. objectId=${objectId}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.splitRoomRecord(objectId);
        }
    },

    /**
     * 刷新直播间信息（标题/分区/状态等）
     * 请求体参数：{ objectId: string }
     */
    '/record/room/refresh': {
        method: POST,
        preCheck: checkObjectId,
        callback: (/** @type {ApiRequest} */ req) => {
            const objectId = req.body['objectId'];
            __log.info(`[Bilive Room Control] Refresh room info. objectId=${objectId}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.refreshRoomInfo(objectId);
        }
    },

    /**
     * 设置直播间自动录制开关（仅提交 autoRecord 单字段）
     * 请求体参数：{ objectId: string, autoRecord: boolean }
     */
    '/record/room/setAutoRecord': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => {
            checkObjectId(req);
            checkAutoRecord(req);
        },
        callback: (/** @type {ApiRequest} */ req) => {
            const objectId = req.body['objectId'];
            const autoRecord = req.body['autoRecord'];
            __log.info(`[Bilive Room Control] Set autoRecord=${autoRecord}. objectId=${objectId}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.setRoomAutoRecord(objectId, autoRecord);
        }
    },

    /**
     * 添加直播间到监控列表
     * 请求体参数：{ roomId: number, autoRecord?: boolean }
     */
    '/record/room/add': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => {
            checkRoomId(req);
            if (req.body['autoRecord'] !== undefined && typeof req.body['autoRecord'] !== 'boolean') {
                __throwMessage('autoRecord must be a boolean.', -3, 400);
            }
        },
        callback: (/** @type {ApiRequest} */ req) => {
            const roomId = req.body['roomId'];
            const autoRecord = req.body['autoRecord'] ?? true;
            __log.info(`[Bilive Room Control] Add room. roomId=${roomId}, autoRecord=${autoRecord}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.addRoom(roomId, autoRecord);
        }
    },

    /**
     * 从监控列表移除直播间
     * 请求体参数：{ objectId: string }
     */
    '/record/room/delete': {
        method: POST,
        preCheck: checkObjectId,
        callback: (/** @type {ApiRequest} */ req) => {
            const objectId = req.body['objectId'];
            __log.info(`[Bilive Room Control] Delete room. objectId=${objectId}, operator=${resolveOperator(req)}`);
            return biliveRecordApi.removeRoom(objectId);
        }
    }
});
