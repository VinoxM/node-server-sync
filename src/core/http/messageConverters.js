import iconv from 'iconv-lite';
import { parse as contentTypeParse } from 'content-type';
import { parse as queryStringParse } from 'querystring';
import { parseMultipart } from './multipartParser.js';
import { readRequestBuffer } from './streamReader.js';

const TYPE_JSON = 'application/json';
const TYPE_FORM = 'application/x-www-form-urlencoded';
const TYPE_TEXT = 'text/plain';
const TYPE_MULTIPART = 'multipart/form-data';

/** 默认请求体体积上限 (5MB) */
export const DEFAULT_BODY_LIMIT = 5 * 1024 * 1024;

/** 多字段转换结果内部标识（避免将普通 JSON 对象中的 `body` 属性误判为多字段包装） */
const CONVERTER_RESULT_SYMBOL = Symbol('MessageConverterResult');

/**
 * 构造显式多字段转换结果（供 multipart 等需同时填充 req.body 与 req.files 的转换器使用）
 * @param {{ body?: any, files?: Array<any> }} payload
 */
export function createConverterResult({ body, files }) {
    return {
        [CONVERTER_RESULT_SYMBOL]: true,
        body,
        files
    };
}

/** 内建默认 MIME 协议消息转换器集合 */
export const BUILTIN_MESSAGE_CONVERTERS = Object.freeze({
    [TYPE_JSON]: (buffer, { charset }) => {
        if (!buffer || buffer.length === 0) return {};
        const text = iconv.decode(buffer, charset || 'utf8').trim();
        if (!text) return {};
        return JSON.parse(text);
    },
    [TYPE_FORM]: (buffer, { charset }) => queryStringParse(iconv.decode(buffer, charset || 'utf8')),
    [TYPE_TEXT]: (buffer, { charset }) => iconv.decode(buffer, charset || 'utf8'),
    [TYPE_MULTIPART]: (buffer, { contentType }) => {
        const boundary = contentType?.parameters?.boundary;
        if (!boundary || typeof boundary !== 'string' || !boundary.trim()) {
            throw { code: -4, msg: 'Invalid multipart boundary', status: 400 };
        }
        const parsed = parseMultipart(buffer, boundary);
        return createConverterResult({
            body: parsed.fields,
            files: parsed.files
        });
    }
});

/**
 * 可扩展 HTTP 协议消息转换器注册表（零宿主耦合，defaultBodyLimit 支持数值或动态 getter）
 */
export class MessageConverterRegistry {
    /** @type {Map<string, Function>} */
    #converters = new Map();

    /** @type {number | (() => number)} */
    #defaultBodyLimit = DEFAULT_BODY_LIMIT;

    /**
     * @param {{
     *   converters?: Record<string, Function>,
     *   defaultBodyLimit?: number | (() => number)
     * }} [options={}]
     */
    constructor(options = {}) {
        const initialConverters = options.converters ?? BUILTIN_MESSAGE_CONVERTERS;
        if (options.defaultBodyLimit !== undefined) {
            this.#defaultBodyLimit = options.defaultBodyLimit;
        }
        for (const [mime, converter] of Object.entries(initialConverters || {})) {
            this.register(mime, converter);
        }
    }

    /**
     * 更新默认请求体体积上限（支持固定数值或动态热更新 getter）
     * @param {number | (() => number)} limitOrGetter
     * @returns {this}
     */
    setDefaultBodyLimit(limitOrGetter) {
        if (typeof limitOrGetter === 'number' || typeof limitOrGetter === 'function') {
            this.#defaultBodyLimit = limitOrGetter;
        }
        return this;
    }

    /**
     * 注册或覆盖指定 MIME 类型的消息转换器
     * @param {string} mimeType
     * @param {Function} converter
     * @returns {this}
     */
    register(mimeType, converter) {
        const cleanMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
        if (!cleanMime) {
            throw new Error('[MessageConverterRegistry] mimeType must be a non-empty string.');
        }
        if (typeof converter !== 'function') {
            throw new Error(`[MessageConverterRegistry] converter for "${cleanMime}" must be a function.`);
        }
        this.#converters.set(cleanMime, converter);
        return this;
    }

    /**
     * 判断指定 MIME 类型是否已注册转换器
     * @param {string} mimeType
     * @returns {boolean}
     */
    has(mimeType) {
        return typeof mimeType === 'string' && this.#converters.has(mimeType.trim().toLowerCase());
    }

    /**
     * 返回全部已注册的 MIME 类型列表（只读）
     * @returns {ReadonlyArray<string>}
     */
    getRegisteredTypes() {
        return Object.freeze(Array.from(this.#converters.keys()));
    }

    #resolveDefaultLimit() {
        if (typeof this.#defaultBodyLimit === 'function') {
            const val = this.#defaultBodyLimit();
            if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
                return val;
            }
            return DEFAULT_BODY_LIMIT;
        }
        return this.#defaultBodyLimit;
    }

    /**
     * 对具备请求体的 HTTP 请求执行 Content-Type 校验、体积受限读流与 MIME 解码，挂载 req.body / req.files
     * @param {any} req
     * @param {Record<string, any>} [config={}]
     * @returns {Promise<void>}
     */
    async decode(req, config = {}) {
        const method = String(req?.method || '').toUpperCase();
        if (method !== 'POST' && method !== 'PUT') {
            return;
        }

        const rawHeader = req.headers?.['content-type'];
        if (!rawHeader || typeof rawHeader !== 'string') {
            throw { code: -5, msg: 'Unsupported Content Type.' };
        }

        let parsedContentType;
        try {
            parsedContentType = contentTypeParse(rawHeader);
        } catch {
            throw { code: -5, msg: 'Unsupported Content Type.' };
        }

        const normalizedType = String(parsedContentType.type || '').toLowerCase();
        const acceptedList = Array.isArray(config?.acceptType)
            ? config.acceptType.map((t) => String(t).trim().toLowerCase())
            : [String(config?.acceptType || TYPE_JSON).trim().toLowerCase()];

        if (!acceptedList.includes(normalizedType)) {
            throw { code: -5, msg: 'Unsupported Content Type.' };
        }

        const converter = this.#converters.get(normalizedType);
        if (!converter) {
            throw { code: -5, msg: 'Unsupported ContentType.', status: 415 };
        }

        const maxLimit = config?.bodyLimit ?? this.#resolveDefaultLimit();
        const fullBuffer = await readRequestBuffer(req, maxLimit);

        try {
            const result = await converter(fullBuffer, {
                req,
                charset: parsedContentType.parameters?.charset,
                contentType: Object.freeze({
                    type: normalizedType,
                    parameters: Object.freeze({ ...(parsedContentType.parameters || {}) })
                }),
                config
            });

            if (result && typeof result === 'object' && result[CONVERTER_RESULT_SYMBOL] === true) {
                req.body = result.body;
                if (result.files !== undefined) {
                    req.files = result.files;
                }
            } else {
                req.body = result;
            }
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && 'status' in error) {
                throw error;
            }
            throw {
                code: -1,
                msg: 'Analysis RequestBody data error.',
                status: 400,
                error: error?.message || String(error)
            };
        }
    }
}

/** 创建带默认内建转换器的新实例 */
export function createDefaultMessageConverterRegistry(options = {}) {
    return new MessageConverterRegistry(options);
}
