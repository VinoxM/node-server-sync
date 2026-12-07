import { NOTIFICATION_LEVEL, VALID_NOTIFICATION_LEVELS } from '../constants/notificationConst.js';

/** 脱敏替换规则：清除 Bearer / PAT / URL 查询串及常见 KV 中的密钥与令牌 */
const SENSITIVE_PATTERNS = [
    [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
    [/\bmbt_[A-Za-z0-9_-]{8,}\b/g, 'mbt_[REDACTED]'],
    [/([?&](?:token|access_token|secret|api_key|apikey|key|password|pwd|auth|sign|signature)=)[^&#\s]+/gi, '$1[REDACTED]'],
    [/((?:password|passwd|secret|token|authorization|apikey|api_key)\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]'],
    [/(https?:\/\/[^/\s:@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2']
];

/** 超长 extra 裁剪时优先保留的根因定位核心键 */
const CORE_EXTRA_KEYS = [
    'action',
    'level',
    'traceId',
    'stage',
    'errorCode',
    'errorSummary',
    'jobName',
    'jobTitle',
    'taskId',
    'rssSubsId',
    'rssResultId',
    'minioId',
    'videoId',
    'roomId',
    'sessionId',
    'gid',
    'hash',
    'uuid',
    'animeName',
    'source',
    'subType',
    'attempt',
    'attempts',
    'maxAttempts',
    'maxRetry',
    'maxRetryWindowMs',
    'durationMs',
    'staleMinutes',
    'successCount',
    'failedCount',
    'complete',
    'failed',
    'total'
];

/**
 * 归一化通知级别（非法或空值回落为 'info'）
 * @param {any} rawLevel
 * @returns {string}
 */
export function normalizeNotificationLevel(rawLevel) {
    const clean = typeof rawLevel === 'string' ? rawLevel.trim().toLowerCase() : '';
    return VALID_NOTIFICATION_LEVELS.includes(clean) ? clean : NOTIFICATION_LEVEL.INFO;
}

/**
 * 将异常对象或错误文本提取为单行、脱敏且长度受控的安全摘要（严禁暴露堆栈与敏感凭据）
 * @param {any} errOrMsg
 * @param {number} [maxLen=300]
 * @returns {string}
 */
export function sanitizeAlertSummary(errOrMsg, maxLen = 300) {
    if (errOrMsg === undefined || errOrMsg === null) {
        return '';
    }
    let raw = '';
    if (typeof errOrMsg === 'string') {
        raw = errOrMsg;
    } else if (typeof errOrMsg === 'object') {
        if (typeof errOrMsg.msg === 'string' && errOrMsg.msg.trim()) {
            raw = errOrMsg.msg;
        } else if (typeof errOrMsg.message === 'string' && errOrMsg.message.trim()) {
            raw = errOrMsg.message;
        } else {
            try {
                raw = JSON.stringify(errOrMsg);
            } catch {
                raw = String(errOrMsg);
            }
        }
    } else {
        raw = String(errOrMsg);
    }

    // 仅保留首行，剥离多行堆栈信息，折叠空白
    let clean = raw.split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
    for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
        clean = clean.replace(pattern, replacement);
    }

    const limit = Math.max(32, Number(maxLen) || 300);
    if (clean.length > limit) {
        return `${clean.slice(0, limit - 3)}...`;
    }
    return clean;
}

/**
 * 安全序列化通知 extra 字段，确保不超过 channel_notification.extra 列长度上限 (默认 4800 字符)
 * 超限时优先保留根因核心字段并裁剪大数组，保证入库结果始终是合法 JSON
 * @param {any} extra
 * @param {number} [maxLength=4800]
 * @returns {string|null}
 */
export function safeSerializeExtra(extra, maxLength = 4800) {
    if (extra === undefined || extra === null) {
        return null;
    }
    if (typeof extra === 'string') {
        return extra.length > maxLength ? `${extra.slice(0, maxLength - 3)}...` : extra;
    }
    if (typeof extra !== 'object') {
        return String(extra);
    }

    let serialized = '';
    try {
        serialized = JSON.stringify(extra);
    } catch {
        return JSON.stringify({
            level: NOTIFICATION_LEVEL.WARN,
            truncated: true,
            errorSummary: 'Notification extra failed to serialize.'
        });
    }

    if (serialized.length <= maxLength) {
        return serialized;
    }

    // 第一轮裁剪：压缩对象内数组至最多 5 项，长字符串截断至 240 字符
    const trimmed = {};
    for (const [k, v] of Object.entries(extra)) {
        if (Array.isArray(v)) {
            trimmed[k] = v.slice(0, 5);
        } else if (typeof v === 'string' && v.length > 240) {
            trimmed[k] = `${v.slice(0, 237)}...`;
        } else {
            trimmed[k] = v;
        }
    }
    trimmed.truncated = true;
    const firstPass = JSON.stringify(trimmed);
    if (firstPass.length <= maxLength) {
        return firstPass;
    }

    // 第二轮裁剪：仅保留核心定位键 + truncated 标记
    const coreOnly = { truncated: true };
    for (const key of CORE_EXTRA_KEYS) {
        if (extra[key] !== undefined) {
            const val = extra[key];
            coreOnly[key] = typeof val === 'string' && val.length > 240
                ? `${val.slice(0, 237)}...`
                : val;
        }
    }
    const secondPass = JSON.stringify(coreOnly);
    if (secondPass.length <= maxLength) {
        return secondPass;
    }

    // 兜底：最小定位对象
    return JSON.stringify({
        action: extra.action ?? null,
        level: normalizeNotificationLevel(extra.level),
        traceId: extra.traceId ?? null,
        errorSummary: sanitizeAlertSummary(extra.errorSummary || 'Payload truncated', 200),
        truncated: true
    });
}
