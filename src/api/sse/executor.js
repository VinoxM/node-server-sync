import { defineSSEChannel } from '#utils/defineUtil.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authManage } from '#modules/account/utils/authPolicyUtil.js';
import { getExecutorSnapshot, SSE_EVENT } from '#core/instance/sshExecutor.js';

/**
 * SSH 执行器实时日志与状态流推送 SSE 频道 (`GET /events?channel=executor&label=...&ticket=...`)
 * 仅限内网 client-manage 且具备 `ops:system:read` 权限的管理员通过一次性短效 Ticket（或标准 Bearer Header）接入
 */
export default defineSSEChannel({
    channel: 'executor',
    allowCIDR,
    allowTicket: true,
    needAuth: authManage(PERMISSION.OPS_SYSTEM_READ, {
        allowTicket: true,
        ticketResourceId: ({ requestQuery }) => requestQuery?.label
    }),
    validator: (req, clients) => {
        const query = req.query;
        const label = query?.label;
        const uname = query?.uname;
        if (typeof label !== 'string' || !__isNotBlank(label)) {
            return false;
        }
        if (typeof uname !== 'string' || !__isNotBlank(uname)) {
            return false;
        }
        return !Array.from(clients['executor'] ?? []).some((c) => c.getRequest()?.query?.uname === uname);
    },
    onConnected: (client, query) => {
        const label = query?.label;
        if (__isBlank(label)) {
            client.emitEvent("message:error", 'Executor label is blank.');
            client.close();
            return;
        }
        const snapshot = getExecutorSnapshot(label) || {};

        const { ready = false, tasksDesc = [], taskSnapshot = {} } = snapshot;

        client.emitEvent(ready ? SSE_EVENT.READY : SSE_EVENT.DESTROY);

        client.emitEvent(SSE_EVENT.PENDING_UPDATE, tasksDesc);

        const std = taskSnapshot?.std || [];
        if (!Array.isArray(std) || std.length === 0) return;
        const desc = taskSnapshot?.desc || 'Unknown';
        client.emitEvent(SSE_EVENT.EXEC_START, desc);
        for (const { chunk, isError } of std) {
            client.emitEvent(isError ? SSE_EVENT.STDERR : SSE_EVENT.STDOUT, chunk);
        }
        if (taskSnapshot?.ended) {
            client.emitEvent(SSE_EVENT.EXEC_END, desc);
        }
    },
    canWrite: (query, opts, client) => {
        const label = query?.label;
        if (__isBlank(label)) return false;
        return opts?.label === label;
    },
    onDisconnected: () => {
    }
});