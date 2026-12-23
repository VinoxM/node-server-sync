import { SCHEDULE_GROUP } from '#constants/scheduleConst.js';
import { defineScheduleJob } from '#utils/defineUtil.js';
import { syncAndRotateExpiringKeys } from '#modules/tailscale/service/tailscaleKeyService.js';
import { scanManagedMachines } from '#modules/tailscale/service/tailscaleMachineService.js';

/**
 * Tailscale Auth-Key 对账续期与受管标签机器只读巡检定时任务
 * 每日凌晨执行：
 * 1. 检查本地 SQLite 托管的 Auth-Key 过期时间、吊销宽限期满旧 Key 并自动轮换临期/失效 Key；
 * 2. 只读扫描受管标签（默认 tag:mihomo-client）下的机器在线状态与疑似僵尸机（仅提醒，不执行删除）。
 */
export default defineScheduleJob({
    scheduleKey: 'tailscaleSync',
    jobName: 'Tailscale Sync',
    defaultCron: '0 30 3 * * *',
    meta: {
        title: 'Tailscale 密钥轮换与机器巡检',
        description: '对账并自动轮换临期 Tailscale Auth-Key，同时只读巡检受管标签下的离线/疑似僵尸机器',
        group: SCHEDULE_GROUP.INTEGRATION,
        tags: ['同步', '代理', 'Tailscale'],
        order: 15
    },
    jobCallback: async () => {
        const keySync = await syncAndRotateExpiringKeys('Schedule');
        const machineScan = await scanManagedMachines({
            strict: false,
            notify: true,
            trigger: 'Schedule'
        });
        return { keySync, machineScan };
    }
});
