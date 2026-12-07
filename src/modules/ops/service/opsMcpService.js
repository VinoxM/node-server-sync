import { formatDuration, formatFileSize } from '#utils/humanUtil.js';
import {
    abortJob,
    cancelJob,
    emitJob,
    getScheduleSnapshots,
    resumeJob
} from '#jobs/scheduleDispatcher.js';
import {
    listNotificationEventMeta,
    queryNotifications
} from '#modules/notification/service/notificationService.js';
import { NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import {
    getLatestStorageSummaryWithClients,
    storageSummaryDimensions
} from '#modules/statistics/service/storageSummaryService.js';
import { API_TOKEN_SCOPES } from '#modules/account/constants/apiTokenConst.js';

/** 进程内存储统计防重入锁 */
let storageSummaryInFlight = false;

/**
 * 格式化单个定时任务快照，补充可读耗时与 ISO 时间
 * @param {import('#types/scheduleTypes.d.ts').ScheduleJobSnapshot} snap
 */
function formatJobSnapshot(snap) {
    const stats = snap.stats || {};
    const meta = snap.meta || {};
    const lastDurationMs = Number(stats.lastDuration) || 0;
    return {
        key: snap.key,
        name: snap.name,
        title: meta.title || snap.name,
        description: meta.description || '',
        group: meta.group || 'general',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        status: snap.status,
        enabled: Boolean(snap.enabled),
        cancelled: Boolean(snap.cancelled),
        is_running: Boolean(snap.isRunning),
        abortable: Boolean(snap.abortable),
        cron: snap.cron || '',
        next_invocation: snap.nextInvocation || null,
        total_runs: Number(stats.totalRuns) || 0,
        success_runs: Number(stats.successRuns) || 0,
        fail_runs: Number(stats.failRuns) || 0,
        last_run_time: stats.lastRunTime ? new Date(stats.lastRunTime).toISOString() : null,
        last_duration_ms: lastDurationMs,
        last_duration_readable: formatDuration(lastDurationMs)
    };
}

/**
 * 在当前快照中按 key 或 name 查找目标任务，找不到时返回可用任务列表帮助 Agent 自纠
 * @param {string} jobName
 */
function resolveTargetJobOrThrow(jobName) {
    const needle = String(jobName ?? '').trim();
    if (!needle) {
        __throwMessage('job_name 不能为空。', -1, 400);
    }
    const snapshots = getScheduleSnapshots({ includeCancelled: true }) || [];
    const matched = snapshots.find(
        (s) => s.key === needle || s.name === needle || s.meta?.title === needle
    );
    if (!matched) {
        const available = snapshots.map((s) => `${s.key} (${s.meta?.title || s.name})`).join(', ');
        __throwMessage(
            `未找到定时任务「${needle}」。当前可用任务：${available || '（暂无已加载任务）'}`,
            -1,
            404
        );
    }
    return matched;
}

/**
 * 1. 查询定时任务运行快照列表
 */
export function listScheduleJobsForMcp({
    group,
    status,
    keyword,
    onlyFailed = false,
    includeCancelled = true
} = {}) {
    const validStatus = status === 'active' || status === 'cancelled' ? status : null;
    const rawList = getScheduleSnapshots({
        status: validStatus,
        includeCancelled: Boolean(includeCancelled)
    }) || [];

    let items = rawList.map(formatJobSnapshot);

    if (group && String(group).trim()) {
        const g = String(group).trim().toLowerCase();
        items = items.filter((j) => String(j.group || '').toLowerCase() === g);
    }
    if (onlyFailed) {
        items = items.filter((j) => j.fail_runs > 0);
    }
    if (keyword && String(keyword).trim()) {
        const kw = String(keyword).trim().toLowerCase();
        items = items.filter((j) =>
            j.key.toLowerCase().includes(kw)
            || j.name.toLowerCase().includes(kw)
            || j.title.toLowerCase().includes(kw)
            || j.description.toLowerCase().includes(kw)
            || j.tags.some((t) => String(t).toLowerCase().includes(kw))
        );
    }

    return {
        total: items.length,
        running_count: items.filter((j) => j.is_running).length,
        failed_jobs_count: items.filter((j) => j.fail_runs > 0).length,
        jobs: items
    };
}

/**
 * 2. 手动触发单个定时任务
 */
export async function triggerScheduleJobForMcp({ jobName } = {}) {
    const target = resolveTargetJobOrThrow(jobName);
    const result = await emitJob(target.key);
    return {
        triggered: true,
        key: target.key,
        name: target.name,
        title: target.meta?.title || target.name,
        result: result ?? null
    };
}

/**
 * 3. 管控单个定时任务（cancel / resume / abort）
 */
export async function controlScheduleJobForMcp({
    jobName,
    action,
    abortRunning = true,
    reason
} = {}) {
    const target = resolveTargetJobOrThrow(jobName);
    let result;
    if (action === 'cancel') {
        result = await cancelJob(target.key, Boolean(abortRunning));
    } else if (action === 'resume') {
        result = await resumeJob(target.key);
    } else if (action === 'abort') {
        result = await abortJob(target.key, reason ? String(reason).trim() : 'Aborted via Ops MCP');
    } else {
        __throwMessage(`不支持的任务操作: ${String(action)}，仅支持 cancel / resume / abort。`, -1, 400);
    }

    return {
        action,
        key: target.key,
        name: target.name,
        title: target.meta?.title || target.name,
        result: result ?? null
    };
}

/**
 * 4. 倒序查询系统通知与告警历史
 */
export async function listNotificationsForMcp({
    event,
    levels,
    onlyAlerts = false,
    traceId,
    keyword,
    sinceHours = 24,
    limit = 20
} = {}) {
    const resolvedLevels = onlyAlerts
        ? [NOTIFICATION_LEVEL.WARN, NOTIFICATION_LEVEL.ERROR]
        : levels;
    return queryNotifications({
        event,
        levels: resolvedLevels,
        traceId,
        keyword,
        sinceHours,
        limit
    });
}

/**
 * 5. 查询全部已注册通知领域事件元数据
 */
export function listNotificationEventsForMcp() {
    return listNotificationEventMeta();
}

/**
 * 6. 获取最新存储容量汇总快照（带 MinIO 客户端聚类与可读字节容量）
 */
export async function getStorageSummaryForMcp() {
    const summary = await getLatestStorageSummaryWithClients();
    if (!summary) {
        return {
            has_snapshot: false,
            summary: null
        };
    }

    const bucketUsage = summary.dimensions?.bucketUsage || {};
    const buckets = Object.entries(bucketUsage)
        .map(([bucket, rawBytes]) => {
            let sortVal = 0n;
            try {
                sortVal = BigInt(String(rawBytes ?? '0').split('.')[0] || '0');
            } catch {
                sortVal = 0n;
            }
            return {
                bucket,
                bytes: String(rawBytes ?? '0'),
                readable_size: formatFileSize(rawBytes),
                _sort: sortVal
            };
        })
        .sort((a, b) => (b._sort > a._sort ? 1 : (b._sort < a._sort ? -1 : 0)))
        .map(({ _sort, ...rest }) => rest);

    return {
        has_snapshot: true,
        id: summary.id,
        summary_at: summary.summaryAt,
        total_count: Number(summary.totalCount) || 0,
        total_size_bytes: String(summary.totalSize ?? '0'),
        total_size_readable: formatFileSize(summary.totalSize),
        minio_clients: summary.dimensions?.minioClient || {},
        buckets
    };
}

/**
 * 7. 触发全库存储容量统计（内置防重入锁）
 */
export async function triggerStorageSummaryForMcp() {
    if (storageSummaryInFlight) {
        return {
            status: 'in_progress',
            message: 'Storage summary job is already running, skipped duplicate trigger.'
        };
    }
    storageSummaryInFlight = true;
    const startedAt = Date.now();
    try {
        await storageSummaryDimensions();
        const latest = await getStorageSummaryForMcp();
        return {
            status: 'completed',
            duration_ms: Date.now() - startedAt,
            duration_readable: formatDuration(Date.now() - startedAt),
            latest
        };
    } finally {
        storageSummaryInFlight = false;
    }
}

/**
 * 8. 一站式健康总览（按当前 Token 持有的 ops:*:read 权限动态装配各子段）
 * @param {Iterable<string>} scopes
 * @param {{ alertHours?: number }} [options={}]
 */
export async function getHealthOverviewForMcp(scopes, { alertHours = 24 } = {}) {
    const scopeSet = scopes instanceof Set ? scopes : new Set(scopes || []);
    const safeAlertHours = Math.min(Math.max(1, Number(alertHours) || 24), 168);

    const overview = {
        generated_at: new Date().toISOString(),
        alert_window_hours: safeAlertHours
    };

    const tasks = [];

    if (scopeSet.has(API_TOKEN_SCOPES.OPS_SCHEDULE_READ)) {
        const jobsData = listScheduleJobsForMcp({ includeCancelled: true });
        overview.schedule = {
            total: jobsData.total,
            running: jobsData.running_count,
            cancelled: jobsData.jobs.filter((j) => j.cancelled).length,
            jobs_with_failures: jobsData.jobs
                .filter((j) => j.fail_runs > 0)
                .map((j) => ({
                    key: j.key,
                    title: j.title,
                    fail_runs: j.fail_runs,
                    last_run_time: j.last_run_time
                }))
        };
    }

    if (scopeSet.has(API_TOKEN_SCOPES.OPS_NOTIFICATION_READ)) {
        tasks.push(
            listNotificationsForMcp({
                onlyAlerts: true,
                sinceHours: safeAlertHours,
                limit: 50
            }).then((alertsRes) => {
                const byEvent = {};
                for (const item of alertsRes.items) {
                    byEvent[item.event] = (byEvent[item.event] || 0) + 1;
                }
                overview.alerts = {
                    total_in_window: alertsRes.total,
                    by_event: byEvent,
                    latest_alerts: alertsRes.items.slice(0, 5).map((item) => ({
                        id: item.id,
                        event: item.event,
                        level: item.level,
                        title: item.title,
                        message: item.message,
                        trace_id: item.traceId,
                        create_time: item.createTime
                    }))
                };
            })
        );
    }

    if (scopeSet.has(API_TOKEN_SCOPES.OPS_STORAGE_READ)) {
        tasks.push(
            getStorageSummaryForMcp().then((storage) => {
                overview.storage = storage.has_snapshot
                    ? {
                        summary_at: storage.summary_at,
                        total_count: storage.total_count,
                        total_size_readable: storage.total_size_readable,
                        top_buckets: storage.buckets.slice(0, 5)
                    }
                    : { has_snapshot: false };
            })
        );
    }

    await Promise.all(tasks);
    return overview;
}
