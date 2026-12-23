import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import {
    assertTailscaleConfigured,
    getTailscaleConfig,
    isTailscaleConfigured,
    listManagedDevices
} from '../client/tailscaleClient.js';
import tailscaleDeviceKeyRep from '../repository/tailscaleDeviceKeyRep.js';

/**
 * 提取去掉 Tailscale 自动冲突后缀（如 `-1`、`-2`）后的基础主机名，用于识别同名副本
 * @param {string} hostname
 * @returns {string}
 */
function extractBaseHostname(hostname) {
    const clean = String(hostname || '').trim().toLowerCase();
    if (!clean) return '';
    return clean.replace(/-\d+$/, '');
}

/**
 * 解析有效正时间戳（毫秒）
 * @param {string | null | undefined} value
 * @returns {number | null}
 */
function parsePositiveTimestampMs(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const ts = Date.parse(value);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    return ts;
}

/**
 * 只读扫描受管 Tag (`tailscale.managedTag`) 下的机器在线状态与疑似僵尸机报告
 * 注意：严格只读，不修改也不删除任何远端机器
 * @param {{ strict?: boolean, notify?: boolean, trigger?: string }} [options={}]
 */
export async function scanManagedMachines(options = {}) {
    const config = options.strict ? assertTailscaleConfigured() : getTailscaleConfig();
    if (!isTailscaleConfigured(config)) {
        __log.warn('[Tailscale Machine Scan] Skip scanManagedMachines: Tailscale integration is disabled or incomplete.');
        return {
            skipped: true,
            reason: 'not_configured',
            managedTag: config.managedTag
        };
    }

    const nowMs = Date.now();
    const scannedAt = new Date(nowMs).toISOString();
    const staleOfflineDays = config.machineScan.staleOfflineDays;

    const [remoteDevices, localRecords] = await Promise.all([
        listManagedDevices(),
        tailscaleDeviceKeyRep.selectAll()
    ]);

    // 本地 hostname -> device 映射（小写归一化）
    const hostnameToDeviceMap = new Map();
    for (const row of localRecords) {
        if (row.hostname) {
            hostnameToDeviceMap.set(row.hostname.trim().toLowerCase(), row.device);
        }
        if (row.device) {
            hostnameToDeviceMap.set(row.device.trim().toLowerCase(), row.device);
        }
    }

    // 统计同基础主机名出现的机器数量，用于识别离线重复副本
    const baseHostnameCounts = new Map();
    for (const d of remoteDevices) {
        const base = extractBaseHostname(d?.hostname);
        if (base) {
            baseHostnameCounts.set(base, (baseHostnameCounts.get(base) || 0) + 1);
        }
    }

    let online = 0;
    let offline = 0;
    const devices = [];
    const suspects = [];

    for (const raw of remoteDevices) {
        const nodeId = String(raw?.nodeId || raw?.id || '').trim();
        const hostname = String(raw?.hostname || '').trim();
        const name = String(raw?.name || '').trim();
        const connectedToControl = raw?.connectedToControl === true;
        const lastSeen = typeof raw?.lastSeen === 'string' && raw.lastSeen.trim() ? raw.lastSeen.trim() : null;
        const addresses = Array.isArray(raw?.addresses) ? raw.addresses : [];
        const tags = Array.isArray(raw?.tags) ? raw.tags : [];
        const ephemeral = Boolean(raw?.ephemeral);

        let offlineDays = null;
        if (connectedToControl) {
            online++;
            offlineDays = 0;
        } else {
            offline++;
            const lastSeenMs = parsePositiveTimestampMs(lastSeen);
            if (lastSeenMs !== null && nowMs >= lastSeenMs) {
                offlineDays = Math.round(((nowMs - lastSeenMs) / (24 * 60 * 60 * 1000)) * 10) / 10;
            }
        }

        const lowerHost = hostname.toLowerCase();
        const baseHost = extractBaseHostname(hostname);
        const matchedDevice = hostnameToDeviceMap.get(lowerHost) || hostnameToDeviceMap.get(baseHost) || null;

        const suspectReasons = [];
        if (!connectedToControl) {
            if (offlineDays !== null && offlineDays >= staleOfflineDays) {
                suspectReasons.push('stale_offline');
            }
            if (baseHost && (baseHostnameCounts.get(baseHost) || 0) > 1) {
                suspectReasons.push('duplicate_hostname_offline');
            }
        }

        const entry = {
            nodeId,
            hostname,
            name,
            addresses,
            tags,
            ephemeral,
            connectedToControl,
            lastSeen: connectedToControl ? null : lastSeen,
            offlineDays,
            matchedDevice,
            untracked: matchedDevice === null,
            suspectReasons
        };

        devices.push(entry);
        if (suspectReasons.length > 0) {
            suspects.push(entry);
        }
    }

    const report = {
        skipped: false,
        managedTag: config.managedTag,
        scannedAt,
        staleOfflineDays,
        total: devices.length,
        online,
        offline,
        suspectCount: suspects.length,
        suspects,
        devices
    };

    __log.info(
        `[Tailscale Machine Scan] tag=${config.managedTag}, total=${report.total}, online=${report.online}, offline=${report.offline}, suspects=${report.suspectCount}`
    );

    if (options.notify === true && suspects.length > 0) {
        Promise.resolve(pushNotification({
            event: NOTIFICATION_EVENT.TAILSCALE,
            title: 'Tailscale 疑似僵尸机器巡检提醒（仅检查）',
            message: `标签 ${config.managedTag} 共 ${report.total} 台机器（在线 ${report.online} / 离线 ${report.offline}），发现 ${report.suspectCount} 台疑似僵尸机，当前未执行自动删除`,
            extra: {
                action: 'machine-scan-report',
                level: NOTIFICATION_LEVEL.WARN,
                trigger: options.trigger || 'Schedule',
                managedTag: config.managedTag,
                total: report.total,
                online: report.online,
                offline: report.offline,
                suspectCount: report.suspectCount,
                suspectHostnames: suspects.slice(0, 10).map((s) => s.hostname || s.nodeId)
            }
        }, options.trigger || 'Schedule')).catch((notifyErr) => {
            __log.warn('[Tailscale Machine Scan] Push scan notification failed.', notifyErr);
        });
    }

    return report;
}

/**
 * 预留入口：受管 Tag 僵尸机器清理方法（待办，当前阶段严格只读，不执行任何删除操作）
 * 待后续确认离线阈值、白名单保护、熔断上限与审批机制后再实施真正清理逻辑
 * @param {{ strict?: boolean, trigger?: string }} [options={}]
 * @returns {Promise<{
 *   executed: false,
 *   mode: 'scan-only',
 *   message: string,
 *   report: Awaited<ReturnType<typeof scanManagedMachines>>
 * }>}
 */
export async function cleanupStaleMachines(options = {}) {
    const report = await scanManagedMachines({
        strict: Boolean(options?.strict),
        notify: false,
        trigger: options?.trigger || 'Manual'
    });
    return {
        executed: false,
        mode: 'scan-only',
        message: 'Zombie machine cleanup is pending design approval; scan-only report returned.',
        report
    };
}
