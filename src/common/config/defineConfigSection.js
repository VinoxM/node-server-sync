import { z } from 'zod';

/**
 * 校验字符串是否为合法正则表达式
 */
export const regexStringSchema = z.string().min(1).refine((pattern) => {
    try {
        // eslint-disable-next-line no-new
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}, { message: 'Invalid regular expression pattern.' });

/**
 * 从 Zod Schema 安全推导默认值（不依赖私有内部字段，兼容 Zod v3/v4）
 * @param {z.ZodTypeAny} schema
 * @returns {{ hasDefault: boolean, value: any }}
 */
export function extractSchemaDefault(schema) {
    if (!schema || typeof schema.safeParse !== 'function') {
        return { hasDefault: false, value: undefined };
    }
    const res = schema.safeParse(undefined);
    if (res.success && res.data !== undefined) {
        return { hasDefault: true, value: res.data };
    }
    return { hasDefault: false, value: undefined };
}

/**
 * 规范化单个字段定义
 * @param {string} fullKey
 * @param {object} rawDef
 */
function normalizeFieldDef(fullKey, rawDef) {
    const derived = extractSchemaDefault(rawDef.schema);
    const hasExplicitDefault = Object.prototype.hasOwnProperty.call(rawDef, 'defaultValue');
    const normalizedChildShape = rawDef.dynamicChildShape
        ? Object.fromEntries(
            Object.entries(rawDef.dynamicChildShape).map(([childKey, childDef]) => [
                childKey,
                normalizeFieldDef(`${fullKey}.*.${childKey}`, childDef)
            ])
        )
        : null;

    return Object.freeze({
        key: fullKey,
        schema: rawDef.schema,
        typeLabel: rawDef.typeLabel || 'any',
        description: rawDef.description || '',
        hotReload: Boolean(rawDef.hotReload),
        sensitive: Boolean(rawDef.sensitive),
        evaluator: Boolean(rawDef.evaluator),
        regexList: Boolean(rawDef.regexList),
        dynamicChildren: Boolean(rawDef.dynamicChildren),
        dynamicChildShape: normalizedChildShape ? Object.freeze(normalizedChildShape) : null,
        deprecated: rawDef.deprecated || null,
        hasDefault: hasExplicitDefault || derived.hasDefault,
        defaultValue: hasExplicitDefault ? rawDef.defaultValue : derived.value
    });
}

/**
 * 声明单个业务域的配置 Schema 与元信息（Code-First 单一真相源）
 * @param {{
 *   id: string,
 *   title: string,
 *   description?: string,
 *   order?: number,
 *   prefix?: string,
 *   fields: Record<string, object>
 * }} config
 */
export function defineConfigSection(config) {
    const prefix = typeof config.prefix === 'string' ? config.prefix.trim() : '';
    const fieldList = [];

    for (const [subKey, rawDef] of Object.entries(config.fields || {})) {
        const fullKey = prefix
            ? (subKey ? `${prefix}.${subKey}` : prefix)
            : subKey;
        fieldList.push(normalizeFieldDef(fullKey, rawDef));
    }

    return Object.freeze({
        id: config.id,
        title: config.title,
        description: config.description || '',
        order: Number.isFinite(config.order) ? config.order : 999,
        prefix,
        fields: Object.freeze(fieldList)
    });
}
