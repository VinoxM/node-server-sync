import { definePlugin } from '#http';

/**
 * 独立 WebSocket Upgrade 协议挂载插件：
 * 通过 `kernel.onHttpServerCreated(httpServer)` 在原生 http.Server 上注册 upgrade 分发器，
 * 与 HTTP 微内核彻底解耦（内核本身零 `ws` 依赖）
 * @param {Array<{ channel: string, path: string, server: import('ws').WebSocketServer }>} wsChannels
 */
export function createWsUpgradePlugin(wsChannels = []) {
    return definePlugin((kernel) => {
        if (!Array.isArray(wsChannels) || wsChannels.length === 0) return;
        const logger = kernel.getLogger();
        kernel.onHttpServerCreated((httpServer) => {
            const getChannel = (pathname) => {
                let result = null;
                wsChannels.some((con) => con.path === pathname && (result = con.server, true));
                return result;
            };
            httpServer.on('upgrade', (request, socket, head) => {
                const baseURL = (request.protocol || 'http') + '://' + request.headers.host + '/';
                const pathname = new URL(request.url, baseURL).pathname;
                const channel = getChannel(pathname);
                if (!channel) {
                    socket.destroy();
                    return;
                }
                channel.handleUpgrade(request, socket, head, (ws) => {
                    channel.emit('connection', ws, request);
                });
            });
            wsChannels.forEach((con) => logger?.info?.(`[Socket] Channel Mapping: [${con.channel}] ${con.path}`));
        });
    });
}
