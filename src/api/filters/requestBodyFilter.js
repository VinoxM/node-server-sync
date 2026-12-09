import iconv from 'iconv-lite';
import { parse as contentTypeParse } from 'content-type';
import { parse as queryStringParse } from 'querystring';
import { parseMultipart } from '#utils/multipartUtil.js';
import { GetterContextSubscribe } from '#core/context/subscribe.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import apiContentTypeConst from '#constants/apiContentTypeConst.js';
import { defineFilter } from '#utils/defineUtil.js';
import { API_FILTER_ORDER } from '#constants/filterOrderConst.js';

const { POST, PUT } = apiMethodConst;
const { TYPE_JSON, TYPE_FORM, TYPE_TEXT, TYPE_MULTIPART } = apiContentTypeConst;

/** 请求体解析策略映射 */
const PARSE_STRATEGIES = {
    [TYPE_JSON]: (buffer, charset) => {
        if (!buffer || buffer.length === 0) return {};
        const text = iconv.decode(buffer, charset || 'utf8').trim();
        if (!text) return {};
        return JSON.parse(text);
    },
    [TYPE_FORM]: (buffer, charset) => queryStringParse(iconv.decode(buffer, charset || 'utf8')),
    [TYPE_TEXT]: (buffer, charset) => iconv.decode(buffer, charset || 'utf8'),
    [TYPE_MULTIPART]: (buffer, charset, req, contentType) => {
        const boundary = contentType?.parameters?.boundary;
        if (!boundary || typeof boundary !== 'string' || !boundary.trim()) {
            throw { code: -4, msg: 'Invalid multipart boundary', status: 400 };
        }
        return parseMultipart(buffer, boundary);
    }
};

/** 默认请求体最大限制 (5MB) */
const defaultRequestBodyLimit = 5 * 1024 * 1024;

/** 订阅全局请求体体积上限配置 */
const requestBodyLimit = new GetterContextSubscribe('RequestBodyLimit', () => __env.getEvaluate('api.requestBodyLimit', defaultRequestBodyLimit));

/**
 * 请求体解析过滤器
 * 优先级: -60
 * 作用: 拦截 POST / PUT 请求流数据，根据 Content-Type 解析为 JSON / Form / Text / Multipart，并挂载到 `req.body` 与 `req.files`
 */
export default defineFilter({
    order: API_FILTER_ORDER.REQUEST_BODY,
    doFilter: (resolve, reject, complete, { req, res, config }) => {
        if (req.method !== POST && req.method !== PUT) return resolve({ req, res, config });
        const contentType = contentTypeParse(req.headers['content-type']);
        const strategy = PARSE_STRATEGIES[contentType.type];
        if (!strategy) {
            return reject({ code: -5, msg: 'Unsupported ContentType.', status: 415 });
        }

        const maxLimit = config?.bodyLimit ?? requestBodyLimit.getValue() ?? defaultRequestBodyLimit;
        let receivedLength = 0;
        let settled = false;
        const chunks = [];

        req.on('data', (chunk) => {
            if (settled) return;
            receivedLength += chunk.length;
            if (receivedLength > maxLimit) {
                settled = true;
                req.destroy();
                return reject({ code: -7, msg: 'Payload Too Large', status: 413 });
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (settled) return;
            settled = true;
            try {
                const fullBuffer = Buffer.concat(chunks);
                const charset = contentType.parameters?.charset;
                const result = strategy(fullBuffer, charset, req, contentType);
                if (contentType.type === TYPE_MULTIPART) {
                    req.body = result.fields;
                    req.files = result.files;
                } else {
                    req.body = result;
                }
                resolve({ req, res, config });
            } catch (error) {
                if (error && typeof error === 'object' && 'code' in error && 'status' in error) {
                    return reject(error);
                }
                reject({
                    code: -1,
                    msg: 'Analysis RequestBody data error.',
                    status: 400,
                    error: error.message
                });
            }
        });

        req.on('error', (err) => {
            if (settled) return;
            settled = true;
            reject({ code: -8, msg: 'Stream Error', error: err });
        });
    }
});