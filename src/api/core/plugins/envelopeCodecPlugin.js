import { definePlugin } from '#http';
import { Tracer } from '#core/infra/tracer.js';
import { getRequestRealIp, maskSensitiveUrl } from '#utils/requestUtil.js';

function formatMethod(method) {
    return ('' + method).toLocaleUpperCase().padEnd(4, ' ');
}

/**
 * node-server 标准响应信封编码器：
 * 包装 `{ code: 0, message: 'Success.', data }`、清理流式心跳、兼容 SSE `done` 帧输出与响应日志控制
 * @type {import('#types/lifecycleTypes.d.ts').ResponseEncoder}
 */
export const nodeServerResponseEncoder = Object.freeze({
    encode(obj, { req, res, route, logger }) {
        const config = route?.config;
        Tracer.clearStreamHeartbeat();
        if (res.destroyed || res.writableEnded || config?.ignoreReturn || res.__customPiped) {
            return;
        }
        const result = {
            code: 0,
            message: 'Success.',
            data: undefined
        };
        if (obj !== undefined) {
            result.data = obj;
        }
        const printParams = [];
        if (res.headersSent) {
            Tracer.tryStreamMessage(result, 'done');
            res.end();
            printParams.push('[Request StreamEnd]');
        } else {
            res.send(result);
            printParams.push('[Request Return]');
        }
        printParams.push(`[${formatMethod(req.method)}]`, maskSensitiveUrl(req.url));
        if (config?.printResponse) {
            printParams.push('==>', result);
        }
        config?.ignoreReturnPrint || logger?.info?.(...printParams);
    }
});

/**
 * node-server 标准异常解析器：
 * 脱敏隐藏未知运行时 Error.message、按 `[-2, -3, -404]` 映射安全文案、兼容流式响应错误收尾
 * @type {import('#types/lifecycleTypes.d.ts').ExceptionResolver}
 */
export const nodeServerExceptionResolver = Object.freeze({
    resolve(ex, { req, res, route, logger }) {
        Tracer.clearStreamHeartbeat();
        const safeUrl = maskSensitiveUrl(req.url);
        if (!route && ex?.code === -404) {
            logger?.info?.(`[Request Access] [${formatMethod(req.method)}] ${safeUrl} From ${getRequestRealIp(req)}`);
        }
        if (ex instanceof Error) {
            logger?.error?.(`[Request Error] Message: ${ex.msg || ex.message} ${ex.error ? `Cause: ${ex.error.message}` : ''}`, ex);
        }
        const resultObj = {
            code: ex?.code !== undefined ? ex.code : -1,
            message: [-2, -3, -404].includes(ex?.code) ? 'Bad Request.' : (ex?.msg || 'Server Error.')
        };
        if (ex && typeof ex === 'object' && ex.data !== undefined) {
            resultObj.data = ex.data;
        }
        let status = 200;
        if (ex && typeof ex === 'object' && 'status' in ex) {
            status = ex.status;
        }
        if (res.destroyed || res.writableEnded) {
            logger?.info?.(`[Request Destroyed] [${formatMethod(req.method)}] ${safeUrl} ==x `, resultObj);
        } else if (res.headersSent) {
            Tracer.tryStreamMessage(resultObj, 'done');
            res.end();
            logger?.info?.(`[Request StreamEnd] [${formatMethod(req.method)}] ${safeUrl} ==x `, resultObj);
        } else {
            res.status(status);
            res.send(resultObj);
            logger?.info?.(`[Request Return] [${formatMethod(req.method)}] ${safeUrl} ==x ${status}:`, resultObj);
        }
    }
});

/**
 * 装配 node-server 标准响应信封编码器与异常解析器插件
 */
export function createEnvelopeCodecPlugin() {
    return definePlugin((kernel) => {
        kernel.setResponseEncoder(nodeServerResponseEncoder);
        kernel.setExceptionResolver(nodeServerExceptionResolver);
    });
}
