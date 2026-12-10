import apiBodyConst from '#constants/apiBodyConst.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { checkBodyKeyNotBlank } from '#utils/preCheckUtil.js';
import { defineRoutes } from '#utils/defineUtil.js';
import { abortJob, cancelJob, emitJob, getScheduleSnapshots, resumeJob, startSchedule } from '#jobs/scheduleDispatcher.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';

const { POST, GET } = apiMethodConst;
const { JOB_NAME } = apiBodyConst;

/** 获取定时任务调度模块通信秘钥 */
const needSecret = () => 'mAou5820.schedule';

/**
 * 定时任务动态调度与运维控制路由模块 (`/schedule/*`)
 */
export default defineRoutes({
    basePath: '/schedule',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.OPS_SCHEDULE_WRITE)
    },

    /**
     * 重启/重新加载所有定时任务调度器
     */
    '/reloadJobs': {
        method: POST,
        callback: () => startSchedule()
    },

    /**
     * 查询所有定时任务运行状态与指标快照
     * 默认包含「计划已取消」的任务（取消仅停止调度，条目保留便于持续展示与恢复）
     */
    '/getJobSnapshots': {
        method: GET,
        needAuth: authManage(PERMISSION.OPS_SCHEDULE_READ),
        ignoreAccessPrint: true,
        ignoreReturnPrint: true,
        callback: () => getScheduleSnapshots()
    },

    /**
     * 取消指定任务的计划（停止调度但保留任务条目，可查询、可手动触发、可恢复）
     * 请求体参数：{ jobName: string }
     */
    '/cancelJob': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, JOB_NAME),
        callback: (/** @type {ApiRequest} */ req) => cancelJob(req.body[JOB_NAME])
    },

    /**
     * 恢复指定任务被取消的计划（清除取消标记并重新注册定时调度）
     * 请求体参数：{ jobName: string }
     */
    '/resumeJob': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, JOB_NAME),
        callback: (/** @type {ApiRequest} */ req) => resumeJob(req.body[JOB_NAME])
    },

    /**
     * 仅中断指定定时任务当前的单次执行（保留定时计划，不注销任务）
     * 请求体参数：{ jobName: string }
     */
    '/abortJob': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, JOB_NAME),
        callback: (/** @type {ApiRequest} */ req) => abortJob(req.body[JOB_NAME])
    },

    /**
     * 手动立即触发执行指定的定时任务
     * 请求体参数：{ jobName: string }
     */
    '/emitJob': {
        method: POST,
        preCheck: (/** @type {ApiRequest} */ req) => checkBodyKeyNotBlank(req, JOB_NAME),
        callback: (/** @type {ApiRequest} */ req) => emitJob(req.body[JOB_NAME])
    }
});
