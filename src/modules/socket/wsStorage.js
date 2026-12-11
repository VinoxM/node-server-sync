import { WebSocketServer } from 'ws';
import { SocketClient } from '#core/infra/socketClient.js';
import { getRequestRealIp } from '#utils/requestUtil.js';
import { admitChannelRequest, compileChannelPolicy, parseRequestUrlSafe } from './channelAdmission.js';

/**
 * @typedef {Object} WSServerConnection
 * @property {WebSocketServer} server - 底层 WebSocketServer 实例
 * @property {string} path - 路由监听路径 (如 `/channel/media`)
 * @property {string} channel - 频道名称
 * @property {import('#types/socketTypes.d.ts').SocketChannelConfig} config - 频道声明配置
 * @property {Readonly<Record<string, any>>} compiledAuth - 启动期预编译鉴权策略
 * @property {SocketClient[]} clients - 当前连接在线的客户端列表
 * @property {(req: any, options?: { authEngine?: import('#api/core/authEngine.js').AuthEngine }) => Promise<{ realIp: string, searchParams: URLSearchParams, actor: import('#types/routeTypes.d.ts').ApiActor }>} admitUpgrade - 握手前置准入执行函数
 */

/** @type {string} WebSocket 默认频道路由前缀 */
const BASE_CHANNEL_PATH = '/channel/';

/**
 * WebSocket 服务端连接池与频道管理器（单例模式，与 SSEStore 同构）
 * - 启动/注册期通过 `compileChannelPolicy` 预编译 RBAC 与安全策略（Default Deny）；
 * - 握手前由 `wsUpgradePlugin` 调用 `entry.admitUpgrade()` 执行前置鉴权（失败直接返回 400/401/403，不升 101）；
 * - 维护 `#clientsByUid` 二级索引，支持 $O(1)$ 定向推送、账号生命周期精准踢线与停机 `1001` 优雅关闭。
 */
class WSStore {
    /** @type {WSStore} 单例实例 */
    static instance = new WSStore();

    /** @type {Map<string, WSServerConnection>} */
    #entriesByChannel = new Map();

    /** @type {Map<string, WSServerConnection>} */
    #entriesByPath = new Map();

    /** @type {Map<string, Map<number, Set<SocketClient>>>} */
    #clientsByUid = new Map();

    #addToUidIndex(channel, client) {
        const uid = client.getUid();
        if (!uid) return;
        let uidMap = this.#clientsByUid.get(channel);
        if (!uidMap) {
            uidMap = new Map();
            this.#clientsByUid.set(channel, uidMap);
        }
        let set = uidMap.get(uid);
        if (!set) {
            set = new Set();
            uidMap.set(uid, set);
        }
        set.add(client);
    }

    #removeFromUidIndex(channel, client) {
        const uid = client.getUid();
        if (!uid) return;
        const uidMap = this.#clientsByUid.get(channel);
        const set = uidMap?.get(uid);
        if (set) {
            set.delete(client);
            if (set.size === 0) {
                uidMap.delete(uid);
            }
        }
        if (uidMap && uidMap.size === 0) {
            this.#clientsByUid.delete(channel);
        }
    }

    /**
     * 注册单个 WebSocket 频道并在启动期预编译其安全策略
     * @param {import('#types/socketTypes.d.ts').SocketChannelConfig} config
     * @param {{ authEngine?: import('#api/core/authEngine.js').AuthEngine, auditMode?: 'off' | 'warn' | 'strict' }} [options={}]
     * @returns {WSServerConnection | null}
     */
    registerChannel(config, options = {}) {
        if (!config || config.disabled === true || !config.channel) {
            return null;
        }
        const channel = String(config.channel).trim();
        if (!channel || this.#entriesByChannel.has(channel)) {
            return null;
        }

        const compiledAuth = compileChannelPolicy('ws', config, options);
        const wss = new WebSocketServer({ noServer: true });
        const rawPath = typeof config.path === 'string' && config.path.trim()
            ? config.path.trim()
            : (BASE_CHANNEL_PATH + channel);
        const channelPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

        /** @type {SocketClient[]} */
        const clients = [];

        /** @type {WSServerConnection} */
        const entry = {
            server: wss,
            path: channelPath,
            channel,
            config,
            compiledAuth,
            clients,
            admitUpgrade: (req, admitOpts = {}) => admitChannelRequest(req, config, compiledAuth, {
                protocol: 'ws',
                clients,
                authEngine: admitOpts.authEngine || options.authEngine,
                checkIpBlocker: true
            })
        };

        this.#entriesByChannel.set(channel, entry);
        this.#entriesByPath.set(channelPath, entry);

        const { onConnect, onMessage, onDisconnected, printMessage = false } = config;
        wss.on('connection', (ws, req, admissionResult) => {
            const realIp = admissionResult?.realIp || getRequestRealIp(req);
            const searchParams = admissionResult?.searchParams || parseRequestUrlSafe(req).searchParams;
            const actor = admissionResult?.actor || req?.actor || null;

            __log?.info?.(`[Socket] ${realIp} ->- ${channelPath}`);
            const client = new SocketClient(ws, channel, channelPath, realIp, {
                actor,
                printMessage: Boolean(printMessage)
            });
            clients.push(client);
            this.#addToUidIndex(channel, client);

            if (typeof onConnect === 'function') {
                void Promise.resolve(onConnect(client, searchParams)).catch((err) => {
                    __log?.error?.(`[Socket] onConnect error on ${channelPath}:`, err?.message || err);
                });
            }

            ws.on('message', (data) => {
                if (typeof onMessage === 'function') {
                    void Promise.resolve(onMessage(data, client)).catch((err) => {
                        __log?.error?.(`[Socket] onMessage error on ${channelPath}:`, err?.message || err);
                    });
                }
            });

            ws.on('close', () => {
                __log?.info?.(`[Socket] ${realIp} -x- ${channelPath}`);
                const index = clients.indexOf(client);
                if (index !== -1) {
                    clients.splice(index, 1);
                }
                this.#removeFromUidIndex(channel, client);
                if (typeof onDisconnected === 'function') {
                    try {
                        onDisconnected(client);
                    } catch (err) {
                        __log?.error?.(`[Socket] onDisconnected error on ${channelPath}:`, err?.message || err);
                    }
                }
            });
        });

        return entry;
    }

    /**
     * 获取全部已注册频道连接配置列表
     * @returns {WSServerConnection[]}
     */
    getConnections() {
        return Array.from(this.#entriesByChannel.values());
    }

    /**
     * 按升级路径 $O(1)$ 查找频道
     * @param {string} pathname
     * @returns {WSServerConnection | null}
     */
    getByPath(pathname) {
        return this.#entriesByPath.get(pathname) || null;
    }

    /**
     * 获取指定频道下活跃客户端快照
     * @param {string} channel
     * @returns {SocketClient[]}
     */
    getClients(channel) {
        const entry = this.#entriesByChannel.get(channel);
        return entry ? Array.from(entry.clients) : [];
    }

    /**
     * 向指定频道广播或按 targetUid $O(1)$ 定向发送消息
     * @param {string} channel
     * @param {string | object} message
     * @param {{ targetUid?: number, ignorePrint?: boolean }} [opts={}]
     * @returns {number} 实际发送目标数
     */
    broadcast(channel, message, opts = {}) {
        let targets;
        const targetUid = Number(opts?.targetUid);
        if (Number.isInteger(targetUid) && targetUid > 0) {
            const uidSet = this.#clientsByUid.get(channel)?.get(targetUid);
            targets = uidSet ? Array.from(uidSet) : [];
        } else {
            targets = this.getClients(channel);
        }
        for (const client of targets) {
            client.send(message, opts?.ignorePrint);
        }
        return targets.length;
    }

    /**
     * 按条件主动关闭指定频道的在线 WS 连接
     * @param {string} channel
     * @param {(client: SocketClient) => boolean} predicate
     * @param {number} [code=1000]
     * @param {string} [reason='']
     * @returns {number}
     */
    closeClients(channel, predicate, code = 1000, reason = '') {
        if (typeof predicate !== 'function') return 0;
        const targets = this.getClients(channel).filter((client) => {
            try {
                return Boolean(predicate(client));
            } catch {
                return false;
            }
        });
        for (const client of targets) {
            client.close(code, reason);
        }
        return targets.length;
    }

    /**
     * 按用户 / 客户端 / 设备维度跨全部 WS 频道精准踢线（与账号禁用、改密、降权、登出、踢设备联动）
     * @param {{ uid?: number, clientId?: string, deviceId?: string }} filter
     * @param {number} [code=4001]
     * @param {string} [reason='Session invalidated']
     * @returns {number}
     */
    closeClientsByUser({ uid, clientId, deviceId } = {}, code = 4001, reason = 'Session invalidated') {
        const numUid = uid !== undefined && uid !== null ? Number(uid) : null;
        const cleanClientId = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
        const cleanDeviceId = typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : null;
        if (!numUid && !cleanClientId && !cleanDeviceId) return 0;

        let total = 0;
        for (const channel of this.#entriesByChannel.keys()) {
            let candidates;
            if (numUid) {
                const uidSet = this.#clientsByUid.get(channel)?.get(numUid);
                candidates = uidSet ? Array.from(uidSet) : [];
            } else {
                candidates = this.getClients(channel);
            }
            for (const client of candidates) {
                if (numUid && client.getUid() !== numUid) continue;
                if (cleanClientId && client.getClientId() !== cleanClientId) continue;
                if (cleanDeviceId && client.getDeviceId() !== cleanDeviceId) continue;
                client.close(code, reason);
                total++;
            }
        }
        return total;
    }

    /**
     * 停机优雅关闭全部频道的活跃 WebSocket 连接（默认 1001 Going Away）
     * @param {number} [code=1001]
     * @param {string} [reason='Server shutting down']
     * @returns {number}
     */
    closeAllClients(code = 1001, reason = 'Server shutting down') {
        let total = 0;
        for (const channel of this.#entriesByChannel.keys()) {
            total += this.closeClients(channel, () => true, code, reason);
        }
        return total;
    }

    /**
     * 清空已注册频道（仅用于隔离单元测试）
     */
    clear() {
        this.closeAllClients(1000, 'Reset');
        for (const entry of this.#entriesByChannel.values()) {
            entry.server?.close?.();
        }
        this.#entriesByChannel.clear();
        this.#entriesByPath.clear();
        this.#clientsByUid.clear();
    }
}

export const getConnections = () => WSStore.instance.getConnections();
export const getWSConnections = getConnections;

export function registerWSChannel(config, options = {}) {
    return WSStore.instance.registerChannel(config, options);
}

/** 兼容旧命名 */
export const storeConnection = registerWSChannel;

export function getWSClients(channel) {
    return WSStore.instance.getClients(channel);
}

/** 兼容旧命名 */
export const getClientsByChannel = getWSClients;

export function broadcastWS(channel, message, opts = {}) {
    return WSStore.instance.broadcast(channel, message, opts);
}

export function closeWSClients(channel, predicate, code = 1000, reason = '') {
    return WSStore.instance.closeClients(channel, predicate, code, reason);
}

export function closeWSClientsByUser(filter, code = 4001, reason = 'Session invalidated') {
    return WSStore.instance.closeClientsByUser(filter, code, reason);
}

export function closeAllWSClients(code = 1001, reason = 'Server shutting down') {
    return WSStore.instance.closeAllClients(code, reason);
}

export function clearWSChannels() {
    WSStore.instance.clear();
}
