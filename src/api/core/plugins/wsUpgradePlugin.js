import http from 'http';
import { definePlugin } from '#http';
import { parseRequestUrlSafe } from '#modules/socket/channelAdmission.js';

/**
 * 在 WebSocket Upgrade 握手前直接向原始 TCP Socket 写回标准 HTTP 错误响应并关闭连接（绝不升级 101）
 * @param {import('net').Socket} socket
 * @param {number} statusCode
 * @param {string} [bodyMessage]
 */
function rejectUpgrade(socket, statusCode, bodyMessage) {
    if (!socket || socket.destroyed || !socket.writable) {
        socket?.destroy?.();
        return;
    }
    const code = Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600 ? statusCode : 403;
    const reason = http.STATUS_CODES[code] || 'Forbidden';
    const body = typeof bodyMessage === 'string' && bodyMessage.trim() ? bodyMessage.trim() : `${reason}.`;
    const byteLen = Buffer.byteLength(body, 'utf8');
    const rawResponse = `HTTP/1.1 ${code} ${reason}\r\n`
        + `Content-Type: text/plain; charset=utf-8\r\n`
        + `Content-Length: ${byteLen}\r\n`
        + `Connection: close\r\n\r\n`
        + body;
    socket.end(rawResponse, () => {
        socket.destroy();
    });
}

/**
 * 独立 WebSocket Upgrade 协议挂载插件：
 * - 通过 `kernel.onHttpServerCreated(httpServer)` 注册 upgrade 分发器（$O(1)$ 路径查表 + 安全 URL 解析）；
 * - 在 `wss.handleUpgrade()` 之前执行 `entry.admitUpgrade()` 全量准入与 RBAC 鉴权，拒绝直接回标准 HTTP 状态码并销毁 Socket；
 * - 通过 `kernel.onDraining()` 在停机排水时立即向活跃 WS 客户端发送 `1001 Going Away` 优雅下线。
 * @param {Array<import('#modules/socket/wsStorage.js').WSServerConnection>} wsChannels
 * @param {{ authEngine?: import('../authEngine.js').AuthEngine }} [options={}]
 */
export function createWsUpgradePlugin(wsChannels = [], options = {}) {
    return definePlugin((kernel) => {
        if (!Array.isArray(wsChannels) || wsChannels.length === 0) return;
        const logger = kernel.getLogger();
        const channelMap = new Map();
        for (const con of wsChannels) {
            if (con?.path && con?.server) {
                channelMap.set(con.path, con);
            }
        }
        if (channelMap.size === 0) return;

        kernel.onDraining(() => {
            for (const con of channelMap.values()) {
                if (Array.isArray(con.clients)) {
                    for (const client of Array.from(con.clients)) {
                        client?.close?.(1001, 'Server shutting down');
                    }
                }
            }
        });

        kernel.onHttpServerCreated((httpServer) => {
            httpServer.on('upgrade', async (request, socket, head) => {
                if (kernel.draining()) {
                    rejectUpgrade(socket, 503, 'Server is shutting down.');
                    return;
                }

                const { pathname } = parseRequestUrlSafe(request);
                const entry = channelMap.get(pathname);
                if (!entry) {
                    rejectUpgrade(socket, 404, 'Not Found.');
                    return;
                }

                let admissionResult = null;
                if (typeof entry.admitUpgrade === 'function') {
                    try {
                        admissionResult = await entry.admitUpgrade(request, {
                            authEngine: options.authEngine
                        });
                    } catch (err) {
                        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
                            ? err.status
                            : 403;
                        const safeMsg = typeof err?.msg === 'string' && err.msg.trim()
                            ? err.msg
                            : (status === 401 ? 'Permission denied.' : 'Forbidden.');
                        logger?.warn?.(`[Socket] Refused upgrade on ${pathname} (${status}): ${safeMsg}`);
                        rejectUpgrade(socket, status, safeMsg);
                        return;
                    }
                }

                if (socket.destroyed || kernel.draining()) {
                    rejectUpgrade(socket, 503, 'Server is shutting down.');
                    return;
                }

                entry.server.handleUpgrade(request, socket, head, (ws) => {
                    entry.server.emit('connection', ws, request, admissionResult);
                });
            });

            channelMap.forEach((con) => logger?.info?.(`[Socket] Channel Mapping: [${con.channel}] ${con.path}`));
        });
    });
}
