/**
 * 内核默认出站响应编码器（裸 JSON / 204 No Content，零业务信封假设）
 * 宿主服务可通过 `kernel.setResponseEncoder(...)` 替换为自定义信封或流式协议
 * @type {import('#types/lifecycleTypes.d.ts').ResponseEncoder}
 */
export const defaultResponseEncoder = Object.freeze({
    encode(result, { res }) {
        if (res.destroyed || res.writableEnded || res.headersSent) {
            return;
        }
        if (result === undefined) {
            res.status(204).end();
            return;
        }
        res.json(result);
    }
});

/**
 * 内核默认全局异常解析器（脱敏兜底，严禁直接透传未知运行时 Error.message）
 * 宿主服务可通过 `kernel.setExceptionResolver(...)` 替换为自定义错误码体系
 * @type {import('#types/lifecycleTypes.d.ts').ExceptionResolver}
 */
export const defaultExceptionResolver = Object.freeze({
    resolve(error, { req, res, logger }) {
        if (error instanceof Error) {
            logger?.error?.(`[HttpKernel] Request error [${req?.method} ${req?.url}]:`, error.msg || error.message, error);
        }
        const status = (error && typeof error === 'object' && typeof error.status === 'number')
            ? error.status
            : 500;
        const payload = {
            code: (error && typeof error === 'object' && error.code !== undefined) ? error.code : -1,
            message: (error && typeof error === 'object' && typeof error.msg === 'string' && error.msg)
                ? error.msg
                : (status === 404 ? 'Not Found.' : 'Server Error.')
        };
        if (error && typeof error === 'object' && error.data !== undefined) {
            payload.data = error.data;
        }
        if (res.destroyed || res.writableEnded) {
            return;
        }
        res.status(status).json(payload);
    }
});
