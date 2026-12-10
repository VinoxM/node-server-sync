/**
 * 带字节体积上限保护的 HTTP 请求体流读取器（零外部依赖）
 * 超限时立即销毁底层连接防止内存膨胀，并拒绝为 413 Payload Too Large
 * @param {import('http').IncomingMessage} req
 * @param {number} maxLimit - 允许读取的最大字节数
 * @returns {Promise<Buffer>}
 */
export function readRequestBuffer(req, maxLimit) {
    return new Promise((resolve, reject) => {
        let receivedLength = 0;
        let settled = false;
        const chunks = [];

        req.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            receivedLength += buf.length;
            if (receivedLength > maxLimit) {
                settled = true;
                req.destroy?.();
                reject({ code: -7, msg: 'Payload Too Large', status: 413 });
                return;
            }
            chunks.push(buf);
        });

        req.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks));
        });

        req.on('error', (err) => {
            if (settled) return;
            settled = true;
            reject({ code: -8, msg: 'Stream Error', error: err });
        });
    });
}
