import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import {
    TAILSCALE_CLEANUP_ACTION,
    TAILSCALE_CLEANUP_RUN_TYPE,
    TAILSCALE_ERROR_MSG
} from '../constants/tailscaleConst.js';
import {
    assertTailscaleConfigured,
    deleteManagedDevice,
    getTailscaleConfig,
    isTailscaleConfigured,
    listManagedDevices
} from '../client/tailscaleClient.js';
import tailscaleDeviceKeyRep from '../repository/tailscaleDeviceKeyRep.js';
import tailscaleMachineCleanupLogRep from '../repository/tailscaleMachineCleanupLogRep.js';

/**
 * 提取去掉 Tailscale 自动冲突后缀（如 `-1`、`-2`）后的基础主机名，用于识别同名副本与归属匹配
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
 * 安全写入审计日志（写库失败记告警但不中断主返回）
 * @param {Array<Record<string, any>>} records
 */
async function safeWriteCleanupLogs(records) {
    if (!Array.isArray(records) || records.length === 0) return;
    try {
        await tailscaleMachineCleanupLogRep.insertBatch(records);
    } catch (err) {
        __log.error('[Tailscale Machine Cleanup] Persist cleanup audit logs failed.', err);
    }
}

/**
 * 只读扫描受管 Tag (`tailscale.managedTag`) 下的机器在线状态、白名单保护状态与疑似僵尸机报告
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

    // 本地 hostname/device -> record 映射（小写归一化）
    const hostnameToRowMap = new Map();
    for (const row of localRecords) {
        if (row.hostname) {
            hostnameToRowMap.set(row.hostname.trim().toLowerCase(), row);
        }
        if (row.device) {
            hostnameToRowMap.set(row.device.trim().toLowerCase(), row);
        }
    }

    // 静态受保护主机名白名单（小写归一化）
    const protectedConfigSet = new Set(
        (config.machineCleanup.protectedHostnames || []).map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    );

    // 统计同基础主机名出现的机器数量，用于识别离线重复副本（仅标记，不自动抢先删）
    const baseHostnameCounts = new Map();
    for (const d of remoteDevices) {
        const base = extractBaseHostname(d?.hostname);
        if (base) {
            baseHostnameCounts.set(base, (baseHostnameCounts.get(base) || 0) + 1);
        }
    }

    let online = 0;
    let offline = 0;
    let protectedCount = 0;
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
        const matchedRow = hostnameToRowMap.get(lowerHost) || hostnameToRowMap.get(baseHost) || null;
        const matchedDevice = matchedRow ? matchedRow.device : null;

        let isProtected = false;
        let protectSource = null;
        if (matchedRow?.protectMachine) {
            isProtected = true;
            protectSource = 'device';
        } else if (protectedConfigSet.has(lowerHost) || (baseHost && protectedConfigSet.has(baseHost))) {
            isProtected = true;
            protectSource = 'config';
        }
        if (isProtected) {
            protectedCount++;
        }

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
            protected: isProtected,
            protectSource,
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
        protectedCount,
        suspectCount: suspects.length,
        suspects,
        devices
    };

    __log.info(
        `[Tailscale Machine Scan] tag=${config.managedTag}, total=${report.total}, online=${report.online}, offline=${report.offline}, protected=${report.protectedCount}, suspects=${report.suspectCount}`
    );

    if (options.notify === true && suspects.length > 0) {
        Promise.resolve(pushNotification({
            event: NOTIFICATION_EVENT.TAILSCALE,
            title: 'Tailscale 疑似僵尸机器巡检提醒',
            message: `标签 ${config.managedTag} 共 ${report.total} 台机器（在线 ${report.online} / 离线 ${report.offline} / 受保护 ${report.protectedCount}），发现 ${report.suspectCount} 台疑似僵尸机`,
            extra: {
                action: 'machine-scan-report',
                level: NOTIFICATION_LEVEL.WARN,
                trigger: options.trigger || 'Schedule',
                managedTag: config.managedTag,
                total: report.total,
                online: report.online,
                offline: report.offline,
                protectedCount: report.protectedCount,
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
 * 定时或手动触发离线僵尸机器清理（遵循统一离线阈值 + 设备白名单保护 + dryRun 演练 + 单次熔断上限 + 审计留痕）
 * 注意：同名重复节点不做抢先自动清理，由管理员在页面手动选择删除。
 * @param {{
 *   strict?: boolean,
 *   trigger?: string,
 *   fromSchedule?: boolean,
 *   dryRun?: boolean,
 *   notify?: boolean
 * }} [options={}]
 */
export async function cleanupStaleMachines(options = {}) {
    const config = options.strict ? assertTailscaleConfigured() : getTailscaleConfig();
    if (!isTailscaleConfigured(config)) {
        return {
            skipped: true,
            reason: 'not_configured',
            managedTag: config.managedTag
        };
    }

    const fromSchedule = Boolean(options.fromSchedule);
    const triggerBy = typeof options.trigger === 'string' && options.trigger.trim()
        ? options.trigger.trim()
        : (fromSchedule ? 'Schedule' : 'Manual');

    // 定时任务模式下若未开启 machineCleanup.enable，退回只读巡检提醒
    if (fromSchedule && !config.machineCleanup.enable) {
        const report = await scanManagedMachines({
            strict: false,
            notify: options.notify !== undefined ? Boolean(options.notify) : true,
            trigger: triggerBy
        });
        return {
            skipped: true,
            reason: 'cleanup_disabled',
            managedTag: config.managedTag,
            report
        };
    }

    const effectiveDryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : config.machineCleanup.dryRun;
    const maxDeletePerRun = config.machineCleanup.maxDeletePerRun;
    const runType = fromSchedule
        ? (effectiveDryRun ? TAILSCALE_CLEANUP_RUN_TYPE.SCHEDULE_DRY_RUN : TAILSCALE_CLEANUP_RUN_TYPE.SCHEDULE_CLEANUP)
        : (effectiveDryRun ? TAILSCALE_CLEANUP_RUN_TYPE.SCHEDULE_DRY_RUN : TAILSCALE_CLEANUP_RUN_TYPE.MANUAL_CLEANUP);

    const report = await scanManagedMachines({
        strict: Boolean(options.strict),
        notify: false,
        trigger: triggerBy
    });
    if (report.skipped) {
        return {
            skipped: true,
            reason: report.reason,
            managedTag: config.managedTag,
            report
        };
    }

    const nowIso = new Date().toISOString();
    const staleCandidates = report.devices.filter(
        (d) => !d.connectedToControl && d.offlineDays !== null && d.offlineDays >= report.staleOfflineDays
    );

    const protectedSkipped = [];
    const deletable = [];
    for (const d of staleCandidates) {
        if (d.protected) {
            protectedSkipped.push(d);
        } else {
            deletable.push(d);
        }
    }

    const logsToPersist = [];

    // 1. 记录被白名单保护跳过的机器
    for (const d of protectedSkipped) {
        logsToPersist.push({
            runType,
            triggerBy,
            action: TAILSCALE_CLEANUP_ACTION.SKIPPED_PROTECTED,
            nodeId: d.nodeId,
            hostname: d.hostname,
            matchedDevice: d.matchedDevice,
            offlineDays: d.offlineDays,
            reason: `protected_by_${d.protectSource || 'whitelist'}`,
            detail: { staleOfflineDays: report.staleOfflineDays, protectSource: d.protectSource },
            createTime: nowIso
        });
    }

    // 2. 单次最大删除数量熔断保护
    if (deletable.length > maxDeletePerRun) {
        logsToPersist.push({
            runType,
            triggerBy,
            action: TAILSCALE_CLEANUP_ACTION.ABORTED_CIRCUIT_BREAKER,
            nodeId: null,
            hostname: null,
            matchedDevice: null,
            offlineDays: null,
            reason: `candidate_count_${deletable.length}_exceeds_limit_${maxDeletePerRun}`,
            detail: {
                dryRun: effectiveDryRun,
                maxDeletePerRun,
                candidateCount: deletable.length,
                protectedSkippedCount: protectedSkipped.length,
                candidateHostnames: deletable.slice(0, 20).map((d) => d.hostname || d.nodeId)
            },
            createTime: nowIso
        });
        await safeWriteCleanupLogs(logsToPersist);

        if (options.notify !== false) {
            Promise.resolve(pushNotification({
                event: NOTIFICATION_EVENT.TAILSCALE,
                title: 'Tailscale 僵尸机器清理触发熔断中止',
                message: `标签 ${config.managedTag} 本次命中 ${deletable.length} 台待删离线机器，超过单次熔断上限（${maxDeletePerRun} 台），已中止操作且未删除任何机器`,
                extra: {
                    action: 'machine-cleanup-aborted',
                    level: NOTIFICATION_LEVEL.ERROR,
                    trigger: triggerBy,
                    managedTag: config.managedTag,
                    dryRun: effectiveDryRun,
                    candidateCount: deletable.length,
                    maxDeletePerRun,
                    candidateHostnames: deletable.slice(0, 10).map((d) => d.hostname || d.nodeId)
                }
            }, triggerBy)).catch((notifyErr) => {
                __log.warn('[Tailscale Machine Cleanup] Push circuit-breaker notification failed.', notifyErr);
            });
        }

        return {
            skipped: false,
            aborted: true,
            reason: 'circuit_breaker',
            dryRun: effectiveDryRun,
            runType,
            managedTag: config.managedTag,
            staleOfflineDays: report.staleOfflineDays,
            maxDeletePerRun,
            candidateCount: deletable.length,
            protectedSkippedCount: protectedSkipped.length,
            deleted: [],
            dryRunMatched: [],
            failed: [],
            report
        };
    }

    // 3. 演练模式（dryRun = true）：只写审计日志，不调用 Tailscale DELETE
    if (effectiveDryRun) {
        const dryRunMatched = [];
        for (const d of deletable) {
            dryRunMatched.push({
                nodeId: d.nodeId,
                hostname: d.hostname,
                matchedDevice: d.matchedDevice,
                offlineDays: d.offlineDays
            });
            logsToPersist.push({
                runType,
                triggerBy,
                action: TAILSCALE_CLEANUP_ACTION.DRY_RUN_MATCH,
                nodeId: d.nodeId,
                hostname: d.hostname,
                matchedDevice: d.matchedDevice,
                offlineDays: d.offlineDays,
                reason: `offline_${d.offlineDays}d_gte_${report.staleOfflineDays}d`,
                detail: { addresses: d.addresses, ephemeral: d.ephemeral, dryRun: true },
                createTime: nowIso
            });
        }
        await safeWriteCleanupLogs(logsToPersist);

        if (options.notify === true && (dryRunMatched.length > 0 || protectedSkipped.length > 0)) {
            Promise.resolve(pushNotification({
                event: NOTIFICATION_EVENT.TAILSCALE,
                title: 'Tailscale 僵尸机器清理演练报告（Dry Run）',
                message: `标签 ${config.managedTag} 演练命中 ${dryRunMatched.length} 台待删离线机器，白名单跳过 ${protectedSkipped.length} 台（未执行实际删除）`,
                extra: {
                    action: 'machine-cleanup-report',
                    level: NOTIFICATION_LEVEL.INFO,
                    trigger: triggerBy,
                    managedTag: config.managedTag,
                    dryRun: true,
                    matchedCount: dryRunMatched.length,
                    protectedSkippedCount: protectedSkipped.length,
                    matchedHostnames: dryRunMatched.slice(0, 10).map((d) => d.hostname || d.nodeId)
                }
            }, triggerBy)).catch((notifyErr) => {
                __log.warn('[Tailscale Machine Cleanup] Push dry-run notification failed.', notifyErr);
            });
        }

        return {
            skipped: false,
            aborted: false,
            dryRun: true,
            runType,
            managedTag: config.managedTag,
            staleOfflineDays: report.staleOfflineDays,
            maxDeletePerRun,
            candidateCount: deletable.length,
            protectedSkippedCount: protectedSkipped.length,
            deleted: [],
            dryRunMatched,
            failed: [],
            report
        };
    }

    // 4. 真实清理模式（dryRun = false）
    const deleted = [];
    const failed = [];

    for (const d of deletable) {
        try {
            const res = await deleteManagedDevice(d.nodeId);
            deleted.push({
                nodeId: d.nodeId,
                hostname: d.hostname,
                matchedDevice: d.matchedDevice,
                offlineDays: d.offlineDays,
                alreadyGone: res.alreadyGone
            });
            logsToPersist.push({
                runType,
                triggerBy,
                action: TAILSCALE_CLEANUP_ACTION.DELETED,
                nodeId: d.nodeId,
                hostname: d.hostname,
                matchedDevice: d.matchedDevice,
                offlineDays: d.offlineDays,
                reason: `offline_${d.offlineDays}d_gte_${report.staleOfflineDays}d`,
                detail: { addresses: d.addresses, ephemeral: d.ephemeral, alreadyGone: res.alreadyGone },
                createTime: nowIso
            });
        } catch (err) {
            failed.push({ nodeId: d.nodeId, hostname: d.hostname });
            logsToPersist.push({
                runType,
                triggerBy,
                action: TAILSCALE_CLEANUP_ACTION.FAILED,
                nodeId: d.nodeId,
                hostname: d.hostname,
                matchedDevice: d.matchedDevice,
                offlineDays: d.offlineDays,
                reason: 'delete_api_failed',
                detail: { status: err?.status ?? 502 },
                createTime: nowIso
            });
        }
    }

    await safeWriteCleanupLogs(logsToPersist);

    if (options.notify === true && (deleted.length > 0 || failed.length > 0)) {
        Promise.resolve(pushNotification({
            event: NOTIFICATION_EVENT.TAILSCALE,
            title: failed.length > 0 ? 'Tailscale 僵尸机器自动清理部分失败' : 'Tailscale 僵尸机器自动清理完成',
            message: `标签 ${config.managedTag} 清理完成：成功删除 ${deleted.length} 台，失败 ${failed.length} 台，白名单跳过 ${protectedSkipped.length} 台`,
            extra: {
                action: 'machine-cleanup-report',
                level: failed.length > 0 ? NOTIFICATION_LEVEL.WARN : NOTIFICATION_LEVEL.SUCCESS,
                trigger: triggerBy,
                managedTag: config.managedTag,
                dryRun: false,
                deletedCount: deleted.length,
                failedCount: failed.length,
                protectedSkippedCount: protectedSkipped.length,
                deletedHostnames: deleted.slice(0, 10).map((d) => d.hostname || d.nodeId)
            }
        }, triggerBy)).catch((notifyErr) => {
            __log.warn('[Tailscale Machine Cleanup] Push cleanup notification failed.', notifyErr);
        });
    }

    return {
        skipped: false,
        aborted: false,
        dryRun: false,
        runType,
        managedTag: config.managedTag,
        staleOfflineDays: report.staleOfflineDays,
        maxDeletePerRun,
        candidateCount: deletable.length,
        protectedSkippedCount: protectedSkipped.length,
        deleted,
        dryRunMatched: [],
        failed,
        report
    };
}

/**
 * 管理员手动单台或批量删除受管标签 (`tag:mihomo-client`) 机器
 * - 强制校验目标机器属于受管标签；
 * - 若命中白名单保护节点且未传 `force: true`，返回 409 拒绝删除；
 * - 每次删除均写入 `tailscale_machine_cleanup_log` 审计记录。
 * @param {{
 *   nodeIds: string[],
 *   force?: boolean,
 *   reason?: string,
 *   triggerBy?: string
 * }} payload
 */
export async function deleteManagedMachines(payload) {
    assertTailscaleConfigured();
    const rawIds = Array.isArray(payload?.nodeIds) ? payload.nodeIds : [];
    const nodeIds = Array.from(new Set(
        rawIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
    ));
    if (nodeIds.length === 0 || nodeIds.length > 50) {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }

    const force = Boolean(payload?.force);
    const reason = typeof payload?.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim().slice(0, 128)
        : 'manual_admin_delete';
    const triggerBy = typeof payload?.triggerBy === 'string' && payload.triggerBy.trim()
        ? payload.triggerBy.trim().slice(0, 64)
        : 'Admin';

    // 先实时扫描受管标签下的机器，校验目标归属与白名单状态
    const report = await scanManagedMachines({ strict: true, notify: false, trigger: triggerBy });
    const deviceMap = new Map(report.devices.map((d) => [d.nodeId, d]));

    const missingOrUnmanaged = nodeIds.filter((id) => !deviceMap.has(id));
    if (missingOrUnmanaged.length > 0) {
        __log.warn(`[Tailscale Machine Delete] Rejected unknown or non-managed nodeIds: ${missingOrUnmanaged.join(', ')}`);
        __throwMessage(TAILSCALE_ERROR_MSG.MACHINE_NOT_FOUND, -1, 403);
    }

    const protectedTargets = nodeIds
        .map((id) => deviceMap.get(id))
        .filter((d) => d?.protected === true);
    if (protectedTargets.length > 0 && !force) {
        __log.warn(`[Tailscale Machine Delete] Blocked deleting protected machine(s) without force=true.`);
        __throwMessage(TAILSCALE_ERROR_MSG.PROTECTED_MACHINE_REQUIRES_FORCE, -1, 409);
    }

    const nowIso = new Date().toISOString();
    const deleted = [];
    const failed = [];
    const logs = [];

    for (const id of nodeIds) {
        const target = deviceMap.get(id);
        try {
            const res = await deleteManagedDevice(id);
            deleted.push({
                nodeId: id,
                hostname: target.hostname,
                matchedDevice: target.matchedDevice,
                alreadyGone: res.alreadyGone
            });
            logs.push({
                runType: TAILSCALE_CLEANUP_RUN_TYPE.MANUAL_DELETE,
                triggerBy,
                action: TAILSCALE_CLEANUP_ACTION.DELETED,
                nodeId: id,
                hostname: target.hostname,
                matchedDevice: target.matchedDevice,
                offlineDays: target.offlineDays,
                reason: target.protected ? `${reason} (force)` : reason,
                detail: {
                    connectedToControl: target.connectedToControl,
                    protected: target.protected,
                    force,
                    addresses: target.addresses,
                    alreadyGone: res.alreadyGone
                },
                createTime: nowIso
            });
        } catch (err) {
            failed.push({ nodeId: id, hostname: target.hostname });
            logs.push({
                runType: TAILSCALE_CLEANUP_RUN_TYPE.MANUAL_DELETE,
                triggerBy,
                action: TAILSCALE_CLEANUP_ACTION.FAILED,
                nodeId: id,
                hostname: target.hostname,
                matchedDevice: target.matchedDevice,
                offlineDays: target.offlineDays,
                reason: 'delete_api_failed',
                detail: { status: err?.status ?? 502 },
                createTime: nowIso
            });
        }
    }

    await safeWriteCleanupLogs(logs);

    return {
        totalRequested: nodeIds.length,
        deleted,
        failed
    };
}

/**
 * 分页查询受管机器清理与演练审计日志
 * @param {{ page?: number, pageSize?: number, runType?: string, action?: string, keyword?: string }} [query={}]
 */
export async function listMachineCleanupLogs(query = {}) {
    return tailscaleMachineCleanupLogRep.selectPage(query);
}
