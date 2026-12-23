import { SCHEDULE_GROUP } from '#constants/scheduleConst.js';
import { defineScheduleJob } from '#utils/defineUtil.js';
import { syncAndRotateExpiringKeys } from '#modules/tailscale/service/tailscaleKeyService.js';
import { cleanupStaleMachines } from '#modules/tailscale/service/tailscaleMachineService.js';

/**
 * Tailscale Auth-Key 对账续期与受管标签机器巡检/僵尸清理定时任务
 * 每日凌晨执行：
 * 1. 检查本地 SQLite 托管的 Auth-Key 过期时间、吊销宽限期满旧 Key 并自动轮换临期/失效 Key；
 * 2. 检查受管标签（默认 tag:mihomo-client）机器：未开启自动清理时仅只读巡检提醒，开启后按 dryRun / 白名单 / 熔断上限执行演练或自动清理并写入审计表。
 */
export default defineScheduleJob({
    scheduleKey: 'tailscaleSync',
    jobName: 'Tailscale Sync',
    defaultCron: '0 30 3 * * *',
    meta: {
        title: 'Tailscale 密钥轮换与机器巡检',
        description: '对账并自动轮换临期 Tailscale Auth-Key，同时巡检或按安全护栏清理受管标签离线僵尸机器',
        group: SCHEDULE_GROUP.INTEGRATION,
        tags: ['同步', '代理', 'Tailscale'],
        order: 15
    },
    jobCallback: async () => {
        const keySync = await syncAndRotateExpiringKeys('Schedule');
        const machineCleanup = await cleanupStaleMachines({
            strict: false,
            fromSchedule: true,
            notify: true,
            trigger: 'Schedule'
        });
        return { keySync, machineCleanup };
    }
});
