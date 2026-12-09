import { z } from 'zod';
import { defineMcpModule } from '#utils/defineUtil.js';
import { allowLanCIDR } from '#constants/allowHostsConst.js';
import { API_TOKEN_SCOPES } from '#modules/account/constants/apiTokenConst.js';
import {
    VALID_NOTIFICATION_EVENTS,
    VALID_NOTIFICATION_LEVELS
} from '#modules/notification/constants/notificationConst.js';
import {
    controlScheduleJobForMcp,
    getHealthOverviewForMcp,
    getStorageSummaryForMcp,
    listNotificationEventsForMcp,
    listNotificationsForMcp,
    listScheduleJobsForMcp,
    triggerScheduleJobForMcp,
    triggerStorageSummaryForMcp
} from '#modules/ops/service/opsMcpService.js';
import { getConfigDiagnosticsForMcp } from '#common/config/configAuditService.js';

const OPS_ANY_READ_SCOPES = Object.freeze([
    API_TOKEN_SCOPES.OPS_SCHEDULE_READ,
    API_TOKEN_SCOPES.OPS_NOTIFICATION_READ,
    API_TOKEN_SCOPES.OPS_STORAGE_READ
]);

const notificationEventEnum = z.enum(/** @type {[string, ...string[]]} */ (VALID_NOTIFICATION_EVENTS));
const notificationLevelEnum = z.enum(/** @type {[string, ...string[]]} */ (VALID_NOTIFICATION_LEVELS));

/**
 * node-server 运维监控与调度 MCP 模块 (`/mcp/ops` + `/mcp` 聚合网关)
 * - 网络边界：强制 allowLanCIDR（公网访问 /mcp 时自动隐藏全部 ops_* 工具）
 * - 身份与权限：需由管理员通过 client-manage 签发含 ops:* Scope 的 PAT，支持按子域 Scope 精细可见
 */
export default defineMcpModule({
    name: 'node-server-ops',
    endpoint: 'ops',
    namespace: 'ops',
    version: '1.0.0',
    realm: 'node-server-ops',
    description: 'Internal operations, scheduled jobs, alert notifications, and MinIO storage telemetry for node-server.',
    allowCIDR: allowLanCIDR,
    includeInGateway: true,
    gatewayPrefix: true,
    hideUnauthorized: true,
    auth: {
        strategies: ['pat'],
        // OR 语义准入：至少持有任意一项 ops:*:read 权限即可进入模块，单工具再执行精确 Scope 隔离
        accessGuard: (authCtx) => {
            const scopeSet = new Set(authCtx.scopes || []);
            return OPS_ANY_READ_SCOPES.some((scope) => scopeSet.has(scope));
        }
    },
    tools: [
        {
            name: 'get_health_overview',
            description: 'Get a single-call health overview combining scheduled job status, recent warn/error alerts, and latest MinIO storage snapshot (filtered dynamically by granted ops scopes).',
            annotations: { readOnlyHint: true },
            inputSchema: {
                alert_hours: z.number().int().min(1).max(168).optional().describe('Alert lookback window in hours (default 24, max 168)')
            },
            handler: ({ alert_hours }, ctx) =>
                getHealthOverviewForMcp(ctx.auth.scopes, { alertHours: alert_hours })
        },
        {
            name: 'get_config_audit',
            description: 'Inspect the latest Code-First configuration audit report (errors, unknown keys, warnings) and sanitized active configuration values with all secrets masked.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                section: z.string().optional().describe('Optional config section id filter (e.g. core, api, auth, storage, schedule, ai, business)'),
                only_issues: z.boolean().optional().describe('When true, only return config items with warnings or errors (default false)'),
                include_values: z.boolean().optional().describe('Include sanitized section key-value listings alongside the audit report (default true)')
            },
            handler: ({ section, only_issues, include_values }) =>
                getConfigDiagnosticsForMcp({
                    section,
                    onlyIssues: Boolean(only_issues),
                    includeValues: include_values !== false
                })
        },
        {
            name: 'list_jobs',
            description: 'List scheduled job snapshots with cron expression, status, run/failure counts, last duration, and next invocation time.',
            scopes: [API_TOKEN_SCOPES.OPS_SCHEDULE_READ],
            annotations: { readOnlyHint: true },
            inputSchema: {
                group: z.string().optional().describe('Filter by job group, e.g. anime, media, system, integration, general'),
                status: z.enum(['active', 'cancelled']).optional().describe('Filter by lifecycle status'),
                keyword: z.string().optional().describe('Search keyword matching key, name, title, description, or tags'),
                only_failed: z.boolean().optional().describe('Only return jobs with fail_runs > 0 (default false)'),
                include_cancelled: z.boolean().optional().describe('Include cancelled jobs (default true)')
            },
            handler: ({ group, status, keyword, only_failed, include_cancelled }) =>
                listScheduleJobsForMcp({
                    group,
                    status,
                    keyword,
                    onlyFailed: Boolean(only_failed),
                    includeCancelled: include_cancelled !== false
                })
        },
        {
            name: 'trigger_job',
            description: 'Manually trigger a scheduled job immediately by schedule key or job name.',
            scopes: [API_TOKEN_SCOPES.OPS_SCHEDULE_WRITE],
            annotations: { idempotentHint: false },
            inputSchema: {
                job_name: z.string().min(1).describe('Schedule key (e.g. subscribeUpdate) or job name')
            },
            handler: ({ job_name }) => triggerScheduleJobForMcp({ jobName: job_name })
        },
        {
            name: 'control_job',
            description: 'Control a scheduled job: cancel its cron schedule, resume a cancelled schedule, or abort the currently running execution.',
            scopes: [API_TOKEN_SCOPES.OPS_SCHEDULE_WRITE],
            annotations: { destructiveHint: true },
            inputSchema: {
                job_name: z.string().min(1).describe('Schedule key or job name'),
                action: z.enum(['cancel', 'resume', 'abort']).describe('Control action: cancel, resume, or abort'),
                abort_running: z.boolean().optional().describe('When action=cancel, whether to also abort in-flight execution (default true)'),
                reason: z.string().max(200).optional().describe('Optional reason when action=abort')
            },
            handler: ({ job_name, action, abort_running, reason }) =>
                controlScheduleJobForMcp({
                    jobName: job_name,
                    action,
                    abortRunning: abort_running !== false,
                    reason
                })
        },
        {
            name: 'list_notifications',
            description: 'Query recent system notifications and alerts in reverse chronological order with traceId and structured root-cause extra payload.',
            scopes: [API_TOKEN_SCOPES.OPS_NOTIFICATION_READ],
            annotations: { readOnlyHint: true },
            inputSchema: {
                event: notificationEventEnum.optional().describe('Filter by domain event name (use list_notification_events to see descriptions)'),
                levels: z.array(notificationLevelEnum).optional().describe('Filter by severity levels: info, success, warn, error'),
                only_alerts: z.boolean().optional().describe('Shortcut to filter only warn and error alerts (default false)'),
                trace_id: z.string().optional().describe('Exact traceId lookup to correlate with server logs'),
                keyword: z.string().optional().describe('Search keyword matching title, message, or extra payload'),
                since_hours: z.number().positive().max(720).optional().describe('Lookback window in hours (default 24)'),
                limit: z.number().int().min(1).max(100).optional().describe('Max items returned (default 20, max 100)')
            },
            handler: ({ event, levels, only_alerts, trace_id, keyword, since_hours, limit }) =>
                listNotificationsForMcp({
                    event,
                    levels,
                    onlyAlerts: Boolean(only_alerts),
                    traceId: trace_id,
                    keyword,
                    sinceHours: since_hours,
                    limit
                })
        },
        {
            name: 'list_notification_events',
            description: 'List all registered notification domain events with Chinese labels, descriptions, and typical extra.action values.',
            scopes: [API_TOKEN_SCOPES.OPS_NOTIFICATION_READ],
            annotations: { readOnlyHint: true },
            handler: () => listNotificationEventsForMcp()
        },
        {
            name: 'get_storage_summary',
            description: 'Get the latest MinIO storage capacity snapshot with total object count, human-readable sizes, client grouping, and buckets sorted by size descending.',
            scopes: [API_TOKEN_SCOPES.OPS_STORAGE_READ],
            annotations: { readOnlyHint: true },
            handler: () => getStorageSummaryForMcp()
        },
        {
            name: 'trigger_storage_summary',
            description: 'Trigger a full MinIO storage usage summary scan and return the refreshed snapshot (guarded against concurrent duplicate triggers).',
            scopes: [API_TOKEN_SCOPES.OPS_STORAGE_WRITE],
            annotations: { idempotentHint: true },
            handler: () => triggerStorageSummaryForMcp()
        }
    ],
    resources: [
        {
            name: 'schedule_snapshots',
            uri: 'ops://schedule/snapshots',
            title: 'Scheduled Jobs Snapshot',
            description: 'Current snapshot of all scheduled jobs and run statistics.',
            mimeType: 'application/json',
            scopes: [API_TOKEN_SCOPES.OPS_SCHEDULE_READ],
            handler: () => listScheduleJobsForMcp({ includeCancelled: true })
        },
        {
            name: 'storage_latest',
            uri: 'ops://storage/latest',
            title: 'Latest Storage Summary',
            description: 'Latest MinIO storage usage snapshot with human-readable sizes.',
            mimeType: 'application/json',
            scopes: [API_TOKEN_SCOPES.OPS_STORAGE_READ],
            handler: () => getStorageSummaryForMcp()
        },
        {
            name: 'notification_events',
            uri: 'ops://notification/events',
            title: 'Notification Event Catalog',
            description: 'Catalog of all registered notification domain events and actions.',
            mimeType: 'application/json',
            scopes: [API_TOKEN_SCOPES.OPS_NOTIFICATION_READ],
            handler: () => listNotificationEventsForMcp()
        }
    ],
    prompts: [
        {
            name: 'daily_inspection',
            title: 'Node-Server Daily Ops Inspection',
            description: 'Guide the agent to inspect scheduled jobs, recent alerts, and storage health to produce an actionable ops report.',
            scopes: [API_TOKEN_SCOPES.OPS_SCHEDULE_READ, API_TOKEN_SCOPES.OPS_NOTIFICATION_READ],
            argsSchema: {
                hours: z.string().optional().describe('Alert lookback window in hours (default "24")')
            },
            handler: ({ hours }) => {
                const safeHours = Math.min(Math.max(1, Number(hours) || 24), 168);
                return `Please perform a node-server operations health inspection for the last ${safeHours} hours:\n`
                    + `1. Call get_health_overview (alert_hours: ${safeHours}) to gather an initial summary.\n`
                    + `2. If there are warn/error alerts, call list_notifications (only_alerts: true, since_hours: ${safeHours}) and analyze root causes using extra.stage, extra.errorCode, extra.errorSummary, and traceId.\n`
                    + `3. If any scheduled jobs have fail_runs > 0, inspect details with list_jobs (only_failed: true).\n`
                    + `4. Summarize findings concisely in Chinese with severity level, root cause, and suggested remediation actions (do not execute write/control tools without explicit user confirmation).`;
            }
        }
    ]
});
