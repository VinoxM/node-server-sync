import { importFolderScripts } from '#utils/importUtil.js';
import { SSEClient } from '#core/infra/sseClient.js';
import { admitChannelRequest, compileChannelPolicy, createChannelError } from './channelAdmission.js';

/**
 * Server-Sent Events (SSE) 服务端连接池与事件广播管理器 (单例模式)
 * 集成共享实时通道准入管线（AuthEngine + CIDR + Secret + 业务 validator），
 * 支持频道维度与按认证 `uid` 二级索引的 $O(1)$ 定向投递，以及按条件主动关闭连接
 */
class SSEStore {
    /** @type {SSEStore} 单例实例 */
    static instance = new SSEStore();

    /** @type {Record<string, SSEClient[]>} 按频道分类存储的活跃 SSEClient 连接列表字典 */
    #clients = {};

    /** @type {Map<string, Map<number, Set<SSEClient>>>} 按频道与 uid 建立的定向投递二级索引 */
    #clientsByUid = new Map();

    /** @type {Map<string, { config: import('#types/socketTypes.d.ts').SSEChannelConfig, compiledAuth: Readonly<Record<string, any>> }>} */
    #channelEntries = new Map();

    constructor() {
    }

    /**
     * 批量初始化注入各频道的静态配置（逐一预编译安全策略）
     * @param {Record<string, import('#types/socketTypes.d.ts').SSEChannelConfig>} [channelConfigs={}]
     */
    initialize(channelConfigs = {}) {
        this.#channelEntries.clear();
        for (const conf of Object.values(channelConfigs || {})) {
            this.registerChannel(conf);
        }
    }

    /**
     * 注册单个频道配置并在启动/注册期预编译安全策略（支持单元测试与动态扩展）
     * @param {import('#types/socketTypes.d.ts').SSEChannelConfig} channelConf
     * @param {{ authEngine?: import('#api/core/authEngine.js').AuthEngine, auditMode?: 'off' | 'warn' | 'strict' }} [options={}]
     */
    registerChannel(channelConf, options = {}) {
        if (!channelConf?.channel || channelConf.disabled === true) return;
        const compiledAuth = compileChannelPolicy('sse', channelConf, options);
        this.#channelEntries.set(channelConf.channel, {
            config: channelConf,
            compiledAuth
        });
    }

    /**
     * 查找频道条目并执行统一实时通道准入管线
     * @param {import('express').Request} req
     * @param {{ channel?: string, publicEntry?: boolean, authEngine?: import('#api/core/authEngine.js').AuthEngine }} [options={}]
     * @returns {Promise<import('#types/socketTypes.d.ts').SSEChannelConfig>}
     */
    async #admitChannel(req, { channel: explicitChannel, publicEntry = false, authEngine } = {}) {
        const channel = typeof explicitChannel === 'string' && __isNotBlank(explicitChannel)
            ? explicitChannel.trim()
            : req.query?.channel;
        if (typeof channel !== 'string' || !__isNotBlank(channel)) {
            throw createChannelError('Channel not found.', 404, -404);
        }
        const entry = this.#channelEntries.get(channel);
        if (!entry) {
            throw createChannelError('Channel not found.', 404, -404);
        }
        if (publicEntry && entry.config.allowPublicEntry === false) {
            throw createChannelError('Forbidden.', 403, -403);
        }
        // SSE 经由 HTTP 路由接入，边缘 ipDisabledGuard 已在 Stage 1 执行，此处避免重复计数
        await admitChannelRequest(req, entry.config, entry.compiledAuth, {
            protocol: 'sse',
            clients: this.#clients,
            authEngine,
            checkIpBlocker: false,
            skipPreAuthenticated: !publicEntry
        });
        return entry.config;
    }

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
     * 将合法的 HTTP 请求升级为 SSE 长连接，并加入到当前频道的连接池中管理
     * @param {import('express').Request} req - HTTP Request
     * @param {import('express').Response} res - HTTP Response
     * @param {{ channel?: string, publicEntry?: boolean, authEngine?: import('#api/core/authEngine.js').AuthEngine }} [options={}]
     * @returns {Promise<SSEClient|null>}
     */
    async store(req, res, options = {}) {
        let channelConf;
        try {
            channelConf = await this.#admitChannel(req, options);
        } catch (err) {
            const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
                ? err.status
                : 403;
            const safeMsg = typeof err?.msg === 'string' && err.msg.trim()
                ? err.msg
                : (status === 404 ? 'Channel not found.' : (status === 401 ? 'Permission denied.' : 'Channel invalid.'));
            __log?.warn?.(`[SSE] Refused sse request (${status}): ${safeMsg}`);
            if (res && !res.headersSent) {
                res.status?.(status);
            }
            res?.end?.(safeMsg);
            return null;
        }

        const clients = this.#clients;
        const channel = channelConf.channel;
        const client = new SSEClient(req, res, channelConf);
        const uname = client.getUname();
        client.setupOnClosed(() => {
            const index = clients[channel]?.indexOf(client) ?? -1;
            if (index !== -1) {
                clients[channel]?.splice(index, 1);
            }
            this.#removeFromUidIndex(channel, client);
            __log?.info?.(`[SSE] Client closed. -x-> ${channel}:${uname}`);
        });
        if (!clients[channel]) {
            clients[channel] = [];
        }
        clients[channel].push(client);
        this.#addToUidIndex(channel, client);
        __log?.info?.(`[SSE] Client connected. <== ${channel}:${uname}`);
        return client;
    }

    /**
     * 获取指定频道下所有活跃 SSE 客户端快照
     * @param {string} channel
     * @returns {SSEClient[]}
     */
    getClients(channel) {
        return Array.from(this.#clients[channel] || []);
    }

    /**
     * 获取当前所有已注册频道的配置快照（供审计与自省使用）
     * @returns {Array<{ channel: string, config: import('#types/socketTypes.d.ts').SSEChannelConfig, compiledAuth: Readonly<Record<string, any>> }>}
     */
    getRegisteredChannels() {
        return Array.from(this.#channelEntries.entries()).map(([channel, entry]) => ({
            channel,
            config: entry.config,
            compiledAuth: entry.compiledAuth
        }));
    }

    /**
     * 按条件主动关闭指定频道的在线 SSE 连接（登出、踢设备、改密、降权时调用）
     * @param {string} channel
     * @param {(client: SSEClient) => boolean} predicate
     * @returns {number} 关闭的连接数
     */
    closeClients(channel, predicate) {
        if (!__isFunction(predicate)) return 0;
        const targets = this.getClients(channel).filter((client) => {
            try {
                return Boolean(predicate(client));
            } catch {
                return false;
            }
        });
        for (const client of targets) {
            client.close();
        }
        return targets.length;
    }

    /**
     * 按用户 / 客户端 / 设备维度跨全部 SSE 频道精准踢线（与账号禁用、改密、降权、登出、踢设备联动）
     * @param {{ uid?: number, clientId?: string, deviceId?: string }} filter
     * @returns {number} 关闭的连接数
     */
    closeClientsByUser({ uid, clientId, deviceId } = {}) {
        const numUid = uid !== undefined && uid !== null ? Number(uid) : null;
        const cleanClientId = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
        const cleanDeviceId = typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim() : null;
        if (!numUid && !cleanClientId && !cleanDeviceId) return 0;

        let total = 0;
        for (const channel of Object.keys(this.#clients)) {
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
                client.close();
                total++;
            }
        }
        return total;
    }

    /**
     * 关闭所有频道下全部在线 SSE 连接（用于停机优雅排水）
     * @returns {number}
     */
    closeAllClients() {
        let total = 0;
        for (const channel of Object.keys(this.#clients)) {
            total += this.closeClients(channel, () => true);
        }
        return total;
    }

    /**
     * 向指定频道下的活跃客户端广播事件与消息（支持 opts.targetUid $O(1)$ 定向投递与异步 canWrite）
     * @param {string} channel - 目标频道名称
     * @param {string} event - 事件名称 (如 'message', 'update', 'status')
     * @param {any} message - 消息数据 (字符串或 JSON 对象)
     * @param {any} [opts] - 附加过滤选项 (透传给 canWrite 判断；支持 targetUid、eventId)
     * @returns {Promise<void>}
     */
    async broadcast(channel, event, message, opts) {
        let targets;
        const targetUid = Number(opts?.targetUid);
        if (Number.isInteger(targetUid) && targetUid > 0) {
            const uidSet = this.#clientsByUid.get(channel)?.get(targetUid);
            targets = uidSet ? Array.from(uidSet) : [];
        } else {
            targets = Array.from(this.#clients[channel] || []);
        }
        if (targets.length === 0) return;

        await Promise.allSettled(
            targets.map((client) => Promise.resolve(client?.emitEvent?.(event, message, opts)))
        );
    }
}

/**
 * 将当前请求升级并存入 SSE 客户端连接池
 * @param {import('express').Request} req - HTTP Request
 * @param {import('express').Response} res - HTTP Response
 * @param {{ channel?: string, publicEntry?: boolean, authEngine?: import('#api/core/authEngine.js').AuthEngine }} [options={}]
 */
export function storeSSE(req, res, options = {}) {
    return SSEStore.instance.store(req, res, options);
}

/**
 * 动态注册单个 SSE 频道（便于测试与扩展）
 * @param {import('#types/socketTypes.d.ts').SSEChannelConfig} channelConf
 * @param {{ authEngine?: import('#api/core/authEngine.js').AuthEngine, auditMode?: 'off' | 'warn' | 'strict' }} [options={}]
 */
export function registerSSEChannel(channelConf, options = {}) {
    SSEStore.instance.registerChannel(channelConf, options);
}

/**
 * 向指定 SSE 频道活跃连接广播或定向投递事件消息
 * @param {string} channel - 目标频道名
 * @param {string} event - 事件类型名
 * @param {any} message - 消息载荷
 * @param {any} [opts] - 过滤控制选项
 */
export function broadcastSSE(channel, event, message, opts) {
    return SSEStore.instance.broadcast(channel, event, message, opts);
}

/**
 * 获取指定频道下活跃 SSE 客户端快照
 * @param {string} channel
 * @returns {SSEClient[]}
 */
export function getSSEClients(channel) {
    return SSEStore.instance.getClients(channel);
}

/**
 * 按条件主动关闭指定频道的 SSE 客户端连接
 * @param {string} channel
 * @param {(client: SSEClient) => boolean} predicate
 * @returns {number}
 */
export function closeSSEClients(channel, predicate) {
    return SSEStore.instance.closeClients(channel, predicate);
}

/**
 * 按用户 / 客户端 / 设备维度跨全部 SSE 频道精准断开连接
 * @param {{ uid?: number, clientId?: string, deviceId?: string }} filter
 * @returns {number}
 */
export function closeSSEClientsByUser(filter) {
    return SSEStore.instance.closeClientsByUser(filter);
}

/**
 * 关闭所有频道的活跃 SSE 连接
 * @returns {number}
 */
export function closeAllSSEClients() {
    return SSEStore.instance.closeAllClients();
}

/**
 * 自动扫描并加载 `@/src/api/sse` 目录下的所有 SSE 频道配置文件
 * @returns {Promise<void>}
 */
export async function sseInitialize() {
    const disabledSSE = Array.from(__env.get('sse.disabled', []));
    const configs = {};
    return importFolderScripts('@/src/api/sse', true, (module, name) => {
        if (disabledSSE.includes(name)) return;
        const channelConf = module.default;
        if (!channelConf || channelConf.disabled === true) return;
        const { channel } = channelConf;
        if (__isNotBlank(channel) && !(channel in configs)) {
            configs[channel] = channelConf;
            __log?.info?.(`[SSE] Loaded sse configuration: ${channel}`);
        }
    }).then(() => SSEStore.instance.initialize(configs));
}
