import { defineRoutes } from '#utils/defineUtil.js';
import { getLatestStorageSummaryWithClients, storageSummaryDimensions } from '#modules/statistics/service/storageSummaryService.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';

const { POST, GET } = apiMethodConst;

/** 获取存储容量统计模块通信秘钥 */
const needSecret = () => 'mAou5820.summary';

/**
 * 存储容量监控与维度快照路由模块 (`/summary/*`)
 */
export default defineRoutes({
    basePath: '/summary',
    defaults: {
        allowCIDR,
        needSecret
    },

    /**
     * 手动触发全库存储用量汇总统计定时任务
     */
    '/storage/doSummary': {
        method: POST,
        needAuth: authManage(PERMISSION.OPS_STORAGE_WRITE),
        callback: () => storageSummaryDimensions()
    },

    /**
     * 查询最新一条存储快照并按 MinIO 客户端标签聚类维度
     * TODO(Phase 2B): 待 node-manage 补齐 generateAuthOptions 后收口为 authManage(PERMISSION.OPS_STORAGE_READ)
     */
    '/storage/getLatestDimensions': {
        method: GET,
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        callback: () => getLatestStorageSummaryWithClients()
    }
});
