import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import { pushNotification } from '#modules/notification/service/notificationService.js';
import { auditConfigSnapshot, getSanitizedConfigView } from './configRegistry.js';

/** 最近一次配置体检报告缓存 */
let lastAuditReport = null;

/**
 * 执行一次配置快照自动体检（默认仅输出告警日志/通知，绝不阻断服务启动或热重载）
 * @param {{
 *   trigger?: 'startup' | 'k3s-reload' | 'manual',
 *   snapshot?: Record<string, any>,
 *   notify?: boolean,
 *   notifier?: (payload: object, createBy?: string) => any
 * }} [options={}]
 */
export async function runConfigAudit(options = {}) {
    const trigger = options.trigger || 'startup';
    const snapshot = options.snapshot ?? globalThis.__env?.getSnapshot?.() ?? {};
    const report = auditConfigSnapshot(snapshot);
    lastAuditReport = {
        ...report,
        trigger
    };

    const { errorCount, warningCount, unknownKeyCount, presentCount, registeredCount } = report.stats;
    if (errorCount === 0 && warningCount === 0) {
        globalThis.__log?.info?.(
            `[ConfigAudit] Passed (${trigger}): ${presentCount}/${registeredCount} registered config keys checked, 0 errors, 0 warnings.`
        );
        return lastAuditReport;
    }

    globalThis.__log?.warn?.(
        `[ConfigAudit] Detected ${errorCount} error(s) and ${warningCount} warning(s) (${unknownKeyCount} unknown key(s)) on ${trigger}.`,
        {
            errors: report.errors.slice(0, 10),
            warnings: report.warnings.slice(0, 10)
        }
    );

    const shouldNotify = options.notify !== undefined
        ? Boolean(options.notify)
        : trigger === 'k3s-reload';

    if (shouldNotify) {
        const notifyFn = typeof options.notifier === 'function' ? options.notifier : pushNotification;
        try {
            await Promise.resolve(notifyFn({
                event: NOTIFICATION_EVENT.SYSTEM_CONFIG,
                title: '系统配置体检发现异常项',
                message: `触发来源 ${trigger}：检测到 ${errorCount} 项校验错误、${warningCount} 项告警（含 ${unknownKeyCount} 项未注册键），请核查配置并及时修正。`,
                extra: {
                    action: 'config-audit-warning',
                    level: errorCount > 0 ? NOTIFICATION_LEVEL.ERROR : NOTIFICATION_LEVEL.WARN,
                    component: 'config-audit',
                    trigger,
                    stats: report.stats,
                    errorsSample: report.errors.slice(0, 10),
                    warningsSample: report.warnings.slice(0, 10)
                }
            }, 'ConfigAudit'));
        } catch (err) {
            globalThis.__log?.warn?.('[ConfigAudit] Failed to push config audit notification:', err?.message || err);
        }
    }

    return lastAuditReport;
}

/**
 * 获取最近一次体检报告（若尚未执行则按当前快照即时体检一次）
 */
export function getLastConfigAuditReport() {
    if (lastAuditReport) {
        return lastAuditReport;
    }
    const snapshot = globalThis.__env?.getSnapshot?.() ?? {};
    return {
        ...auditConfigSnapshot(snapshot),
        trigger: 'on-demand'
    };
}

/**
 * 供 Ops MCP / 内部诊断端点读取的脱敏配置与体检视图
 * @param {{ section?: string, onlyIssues?: boolean, includeValues?: boolean }} [options={}]
 */
export function getConfigDiagnosticsForMcp(options = {}) {
    const snapshot = globalThis.__env?.getSnapshot?.() ?? {};
    const view = getSanitizedConfigView(snapshot, {
        section: options.section,
        onlyIssues: Boolean(options.onlyIssues)
    });
    const includeValues = options.includeValues !== false;
    return {
        trigger: lastAuditReport?.trigger || 'on-demand',
        audit: view.audit,
        ...(includeValues ? { sections: view.sections } : {})
    };
}
