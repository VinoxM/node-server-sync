import { evaluate } from 'mathjs';
import { getItem } from '#utils/objectUtil.js';
import coreSchema from './schemas/coreSchema.js';
import apiSchema from './schemas/apiSchema.js';
import authSchema from './schemas/authSchema.js';
import storageSchema from './schemas/storageSchema.js';
import scheduleSchema from './schemas/scheduleSchema.js';
import aiSchema from './schemas/aiSchema.js';
import businessSchema from './schemas/businessSchema.js';

const MISSING = Symbol('CONFIG_MISSING');
const SENSITIVE_KEY_PATTERN = /(password|secret|secretKey|privateKey|passphrase|apiKey|token)$/i;

/** 全部已注册的配置领域（按 order 排序） */
export const CONFIG_SECTIONS = Object.freeze(
    [
        coreSchema,
        apiSchema,
        authSchema,
        storageSchema,
        scheduleSchema,
        aiSchema,
        businessSchema
    ].sort((a, b) => a.order - b.order)
);

/** @type {Map<string, { section: object, field: object }>} */
const FIELD_INDEX = new Map();
/** @type {Array<{ section: object, field: object }>} */
const DYNAMIC_PARENT_FIELDS = [];

for (const section of CONFIG_SECTIONS) {
    for (const field of section.fields) {
        if (FIELD_INDEX.has(field.key)) {
            throw new Error(`[ConfigRegistry] Duplicate config key registered: ${field.key}`);
        }
        const entry = { section, field };
        FIELD_INDEX.set(field.key, entry);
        if (field.dynamicChildren) {
            DYNAMIC_PARENT_FIELDS.push(entry);
        }
    }
}

/**
 * 获取全部已注册字段定义列表
 */
export function getAllFieldDefinitions() {
    return Array.from(FIELD_INDEX.values()).map(({ section, field }) => ({
        sectionId: section.id,
        sectionTitle: section.title,
        ...field
    }));
}

/**
 * 按完整点分键获取单个字段定义
 * @param {string} key
 */
export function getFieldDefinition(key) {
    return FIELD_INDEX.get(key)?.field || null;
}

/**
 * 对敏感配置值进行递归掩码脱敏（绝不泄露密码、私钥、密钥、Token）
 * @param {any} value
 * @param {string} [keyPath='']
 * @param {boolean} [forceSensitive=false]
 * @returns {any}
 */
export function maskSensitiveValue(value, keyPath = '', forceSensitive = false) {
    if (value === undefined || value === null) return value;

    const leafKey = String(keyPath).split('.').pop() || '';
    const isSensitive = forceSensitive || SENSITIVE_KEY_PATTERN.test(leafKey);

    if (Array.isArray(value)) {
        if (isSensitive && value.every((item) => typeof item !== 'object' || item === null)) {
            return '***';
        }
        return value.map((item, idx) => {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                return maskSensitiveValue(item, `${keyPath}[${idx}]`, false);
            }
            return isSensitive ? '***' : item;
        });
    }

    if (typeof value === 'object') {
        const masked = {};
        for (const [k, v] of Object.entries(value)) {
            const childForce = forceSensitive && SENSITIVE_KEY_PATTERN.test(k)
                ? true
                : SENSITIVE_KEY_PATTERN.test(k);
            // clash.subscription.sources 数组内每项的 url 包含订阅 token
            const isClashSourceUrl = keyPath.startsWith('clash.subscription.sources') && k === 'url';
            masked[k] = maskSensitiveValue(v, `${keyPath}.${k}`, childForce || isClashSourceUrl);
        }
        return masked;
    }

    return isSensitive ? '***' : value;
}

/**
 * 尝试对支持 mathjs 表达式的配置项求值
 * @param {any} rawValue
 * @returns {{ ok: boolean, value: any, error?: string }}
 */
function tryEvaluateValue(rawValue) {
    if (typeof rawValue === 'number') {
        return { ok: true, value: rawValue };
    }
    if (typeof rawValue === 'string') {
        try {
            const evaluated = evaluate(rawValue);
            if (typeof evaluated === 'number' && Number.isFinite(evaluated)) {
                return { ok: true, value: evaluated };
            }
            return { ok: false, value: rawValue, error: `Expression did not evaluate to a finite number: ${rawValue}` };
        } catch (err) {
            return { ok: false, value: rawValue, error: err?.message || 'Invalid expression.' };
        }
    }
    return { ok: false, value: rawValue, error: `Expected number or math expression string, got ${typeof rawValue}` };
}

/**
 * 收集配置快照中的所有叶子路径（遇到已注册的 dynamicChildren 或对象数组时停止继续下钻）
 * @param {Record<string, any>} obj
 * @param {string} [prefix='']
 * @param {string[]} [out=[]]
 * @returns {string[]}
 */
function collectLeafPaths(obj, prefix = '', out = []) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        if (prefix) out.push(prefix);
        return out;
    }

    const keys = Object.keys(obj);
    if (keys.length === 0) {
        if (prefix) out.push(prefix);
        return out;
    }

    for (const k of keys) {
        const fullKey = prefix ? `${prefix}.${k}` : k;
        const val = obj[k];

        if (FIELD_INDEX.has(fullKey)) {
            const def = FIELD_INDEX.get(fullKey).field;
            if (def.dynamicChildren || Array.isArray(val) || !val || typeof val !== 'object') {
                out.push(fullKey);
                continue;
            }
        }

        if (val && typeof val === 'object' && !Array.isArray(val)) {
            collectLeafPaths(val, fullKey, out);
        } else {
            out.push(fullKey);
        }
    }
    return out;
}

/**
 * 对完整配置快照执行全量体检（类型、mathjs 表达式、正则列表、动态子键拼写与未知键扫描）
 * @param {Record<string, any>} snapshot
 */
export function auditConfigSnapshot(snapshot = {}) {
    const errors = [];
    const warnings = [];
    let presentCount = 0;

    // 1. 校验全部已注册字段
    for (const { field } of FIELD_INDEX.values()) {
        const raw = getItem(snapshot, field.key, MISSING);
        if (raw === MISSING || raw === undefined) {
            continue;
        }
        presentCount += 1;

        if (field.deprecated) {
            warnings.push({
                key: field.key,
                reason: 'deprecated',
                message: `Configuration key '${field.key}' is deprecated: ${field.deprecated}`
            });
        }

        // 1a. 若声明了 dynamicChildShape，对动态子对象执行精确子键拼写与类型检查
        if (field.dynamicChildren && field.dynamicChildShape && raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [dynamicName, childObj] of Object.entries(raw)) {
                if (!childObj || typeof childObj !== 'object' || Array.isArray(childObj)) {
                    errors.push({
                        key: `${field.key}.${dynamicName}`,
                        message: 'Expected object configuration block.',
                        valueMasked: maskSensitiveValue(childObj, `${field.key}.${dynamicName}`, field.sensitive)
                    });
                    continue;
                }
                for (const [subKey, subVal] of Object.entries(childObj)) {
                    const subDef = field.dynamicChildShape[subKey];
                    const fullSubKey = `${field.key}.${dynamicName}.${subKey}`;
                    if (!subDef) {
                        warnings.push({
                            key: fullSubKey,
                            reason: 'unknown_key',
                            message: `Unknown sub-key '${subKey}' under '${field.key}.${dynamicName}'. Allowed keys: ${Object.keys(field.dynamicChildShape).join(', ')}.`
                        });
                        continue;
                    }
                    const checkVal = subDef.evaluator ? tryEvaluateValue(subVal) : { ok: true, value: subVal };
                    if (!checkVal.ok) {
                        errors.push({
                            key: fullSubKey,
                            message: checkVal.error,
                            valueMasked: maskSensitiveValue(subVal, fullSubKey, subDef.sensitive)
                        });
                        continue;
                    }
                    const parsed = subDef.schema.safeParse(checkVal.value);
                    if (!parsed.success) {
                        const detail = parsed.error.issues.map((i) => i.message).join('; ');
                        errors.push({
                            key: fullSubKey,
                            message: detail,
                            valueMasked: maskSensitiveValue(subVal, fullSubKey, subDef.sensitive)
                        });
                    }
                }
            }
            continue;
        }

        // 1b. 支持 mathjs 表达式求值
        let valueToValidate = raw;
        if (field.evaluator) {
            const evalRes = tryEvaluateValue(raw);
            if (!evalRes.ok) {
                errors.push({
                    key: field.key,
                    message: evalRes.error,
                    valueMasked: maskSensitiveValue(raw, field.key, field.sensitive)
                });
                continue;
            }
            valueToValidate = evalRes.value;
        }

        // 1c. 执行 Zod Schema 校验（含 regexStringSchema / 数组元素校验）
        const parsed = field.schema.safeParse(valueToValidate);
        if (!parsed.success) {
            const detail = parsed.error.issues
                .map((issue) => {
                    const p = issue.path?.length ? `[${issue.path.join('.')}] ` : '';
                    return `${p}${issue.message}`;
                })
                .join('; ');
            errors.push({
                key: field.key,
                message: detail,
                valueMasked: maskSensitiveValue(raw, field.key, field.sensitive)
            });
        }
    }

    // 2. 扫描快照中的未知键（防拼写错误静默失效）
    const leafPaths = collectLeafPaths(snapshot);
    for (const pathKey of leafPaths) {
        if (FIELD_INDEX.has(pathKey)) {
            continue;
        }
        const underDynamic = DYNAMIC_PARENT_FIELDS.some(
            ({ field }) => pathKey === field.key || pathKey.startsWith(`${field.key}.`)
        );
        if (underDynamic) {
            continue;
        }
        warnings.push({
            key: pathKey,
            reason: 'unknown_key',
            message: `Unregistered configuration key '${pathKey}' (possible typo or legacy unused config).`
        });
    }

    const unknownKeyCount = warnings.filter((w) => w.reason === 'unknown_key').length;

    return {
        ok: errors.length === 0,
        checkedAt: new Date().toISOString(),
        stats: {
            registeredCount: FIELD_INDEX.size,
            presentCount,
            errorCount: errors.length,
            warningCount: warnings.length,
            unknownKeyCount
        },
        errors,
        warnings
    };
}

/**
 * 导出脱敏后的当前生效配置诊断视图（按领域分组）
 * @param {Record<string, any>} snapshot
 * @param {{ section?: string, onlyIssues?: boolean }} [options={}]
 */
export function getSanitizedConfigView(snapshot = {}, options = {}) {
    const audit = auditConfigSnapshot(snapshot);
    const errorKeySet = new Set(audit.errors.map((e) => e.key));
    const warningKeySet = new Set(audit.warnings.map((w) => w.key));
    const sectionFilter = typeof options.section === 'string' ? options.section.trim() : '';
    const onlyIssues = Boolean(options.onlyIssues);

    const sections = CONFIG_SECTIONS
        .filter((sec) => !sectionFilter || sec.id === sectionFilter)
        .map((sec) => {
            const items = sec.fields
                .map((field) => {
                    const raw = getItem(snapshot, field.key, MISSING);
                    const isConfigured = raw !== MISSING && raw !== undefined;
                    const effectiveRaw = isConfigured
                        ? raw
                        : (field.hasDefault ? field.defaultValue : undefined);

                    const hasError = errorKeySet.has(field.key)
                        || Array.from(errorKeySet).some((k) => k.startsWith(`${field.key}.`));
                    const hasWarning = warningKeySet.has(field.key)
                        || Array.from(warningKeySet).some((k) => k.startsWith(`${field.key}.`));

                    // 避免把超大 sqlite.db DDL 原文塞进诊断视图，仅返回库与表数量摘要
                    let displayValue;
                    if (field.key === 'sqlite.db' && effectiveRaw && typeof effectiveRaw === 'object') {
                        displayValue = Object.fromEntries(
                            Object.entries(effectiveRaw).map(([db, tables]) => [
                                db,
                                Array.isArray(tables) ? `${tables.length} tables` : tables
                            ])
                        );
                    } else {
                        displayValue = maskSensitiveValue(effectiveRaw, field.key, field.sensitive);
                    }

                    return {
                        key: field.key,
                        type: field.typeLabel,
                        configured: isConfigured,
                        value: displayValue,
                        defaultValue: field.hasDefault
                            ? maskSensitiveValue(field.defaultValue, field.key, field.sensitive)
                            : null,
                        hotReload: field.hotReload,
                        sensitive: field.sensitive,
                        description: field.description,
                        status: hasError ? 'error' : (hasWarning ? 'warning' : 'ok')
                    };
                })
                .filter((item) => !onlyIssues || item.status !== 'ok');

            return {
                id: sec.id,
                title: sec.title,
                description: sec.description,
                items
            };
        })
        .filter((sec) => !onlyIssues || sec.items.length > 0);

    return {
        audit,
        sections
    };
}

function formatDefaultForDoc(field) {
    if (!field.hasDefault) return '—';
    if (field.sensitive) return '`***`';
    const val = field.defaultValue;
    if (val === null) return '`null`';
    if (typeof val === 'string') return `\`"${val}"\``;
    if (typeof val === 'number' || typeof val === 'boolean') return `\`${String(val)}\``;
    if (Array.isArray(val)) return val.length === 0 ? '`[]`' : `\`${JSON.stringify(val)}\``;
    if (typeof val === 'object') return Object.keys(val).length === 0 ? '`{}`' : `\`${JSON.stringify(val)}\``;
    return `\`${String(val)}\``;
}

function escapeMdCell(text) {
    return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * 从 Code-First 注册表自动生成全站配置参考手册 Markdown
 * @returns {string}
 */
export function renderConfigReferenceMarkdown() {
    const lines = [
        '# `node-server` 配置项参考手册',
        '',
        '> 本文件由 [`scripts/generateConfigDocs.js`](../scripts/generateConfigDocs.js) 基于 `src/common/config/schemas/` 自动生成，**请勿手动编辑**。  ',
        '> 新增或修改配置项后，请更新对应域 Schema 并执行 `npm run gen:config-doc` 重新生成。',
        '',
        '## 配置加载优先级（由低到高覆盖）',
        '',
        '1. `resource/application.yaml`（基础默认配置）',
        '2. `resource/application-main.yaml` / `resource/application-sqlite.yaml`（通用与表结构 Profile）',
        '3. `resource/application-dev.yaml`（本地开发 Profile，由 `--active=main,sqlite,dev` 激活）',
        '4. K3s ConfigMap `node-server-extra-config`（`k3s-deployments/node-server/extra-config.yaml`，线上实时热覆盖）',
        '',
        '## 热更新说明',
        '',
        '- **热更新 = 是**：修改 K3s ConfigMap 后通过 `k3sWatchWorker` 自动重新加载并生效，无需重启 Pod。',
        '- **热更新 = 否**：仅在进程启动期初始化读取，修改后需滚动重启 `node-server` Pod 生效。',
        ''
    ];

    for (const section of CONFIG_SECTIONS) {
        lines.push(`## ${section.title} (\`${section.id}\`)`);
        lines.push('');
        if (section.description) {
            lines.push(section.description);
            lines.push('');
        }
        lines.push('| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |');
        lines.push('| :--- | :--- | :--- | :---: | :---: | :--- |');
        for (const field of section.fields) {
            const hotBadge = field.hotReload ? '是' : '否';
            const sensitiveBadge = field.sensitive ? '是' : '否';
            lines.push(
                `| \`${escapeMdCell(field.key)}\` | \`${escapeMdCell(field.typeLabel)}\` | ${formatDefaultForDoc(field)} | ${hotBadge} | ${sensitiveBadge} | ${escapeMdCell(field.description)} |`
            );
            if (field.dynamicChildShape) {
                for (const [subKey, subDef] of Object.entries(field.dynamicChildShape)) {
                    const subHot = subDef.hotReload ? '是' : '否';
                    const subSensitive = subDef.sensitive ? '是' : '否';
                    lines.push(
                        `| \`${escapeMdCell(`${field.key}.<name>.${subKey}`)}\` | \`${escapeMdCell(subDef.typeLabel)}\` | ${formatDefaultForDoc(subDef)} | ${subHot} | ${subSensitive} | ${escapeMdCell(subDef.description)} |`
                    );
                }
            }
        }
        lines.push('');
    }

    return `${lines.join('\n')}\n`;
}
