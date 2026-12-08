import { importFolderScripts } from "#utils/importUtil.js";
import { SSEClient } from "#core/infra/sseClient.js";

/**
 * @typedef {Object} SSEChannelConfig
 * @property {string} channel - SSE 频道标识名称
 * @property {boolean} [allowPublicEntry=true] - 是否允许通过内网通用 `GET /events` 入口接入（需用户鉴权的频道应设为 false）
 * @property {(req: import('express').Request, clients: Record<string, SSEClient[]>) => boolean|Promise<boolean>} validator - 连接权限验证函数
 * @property {(client: SSEClient, query: any) => void|Promise<void>} [onConnected] - 客户端成功连接回调
 * @property {(client: SSEClient) => void} [onConfigurationRefreshed] - 配置热刷新联动回调
 * @property {(client: SSEClient) => void} [onDisconnected] - 客户端断开连接回调
 * @property {(query: any, opts: any, client: SSEClient) => boolean|Promise<boolean>} [canWrite] - 事件写入过滤判定函数
 */

/**
 * Server-Sent Events (SSE) 服务端连接池与事件广播管理器 (单例模式)
 * 支持频道维度与按认证 `uid` 二级索引的 $O(1)$ 定向投递，以及按条件主动关闭连接
 */
class SSEStore {
    /** @type {SSEStore} 单例实例 */
    static instance = new SSEStore();

    /** @type {Record<string, SSEClient[]>} 按频道分类存储的活跃 SSEClient 连接列表字典 */
    #clients = {};

    /** @type {Map<string, Map<number, Set<SSEClient>>>} 按频道与 uid 建立的定向投递二级索引 */
    #clientsByUid = new Map();

    /** @type {Record<string, SSEChannelConfig>|null} 已加载的频道配置映射字典 */
    #channelConfigs = null;

    constructor() {
    }

    /**
     * 初始化注入各频道的静态路由与权限配置
     * @param {Record<string, SSEChannelConfig>} [channelConfigs={}] - 频道配置字典
     */
    initialize(channelConfigs = {}) {
        this.#channelConfigs = channelConfigs;
    }

    /**
     * 动态注册单个频道配置（便于单元测试与扩展）
     * @param {SSEChannelConfig} channelConf
     */
    registerChannel(channelConf) {
        if (!channelConf?.channel || !__isFunction(channelConf.validator)) return;
        if (!this.#channelConfigs) {
            this.#channelConfigs = {};
        }
        this.#channelConfigs[channelConf.channel] = channelConf;
    }

    /**
     * 校验请求中的 channel 是否合法并满足 validator 权限规则（支持同步/异步 validator）
     * @param {import('express').Request} req - HTTP Request
     * @param {{ channel?: string, publicEntry?: boolean }} [options={}]
     * @returns {Promise<SSEChannelConfig|null>}
     */
    async #verifyChannel(req, { channel: explicitChannel, publicEntry = false } = {}) {
        const channel = typeof explicitChannel === 'string' && __isNotBlank(explicitChannel)
            ? explicitChannel.trim()
            : req.query?.channel;
        if (typeof channel !== 'string' || !__isNotBlank(channel)) {
            return null;
        }
        const conf = this.#channelConfigs?.[channel];
        if (!conf) {
            return null;
        }
        if (publicEntry && conf.allowPublicEntry === false) {
            return null;
        }
        const valid = await Promise.resolve(conf.validator?.(req, this.#clients));
        return valid ? conf : null;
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
     * @param {{ channel?: string, publicEntry?: boolean }} [options={}]
     * @returns {Promise<SSEClient|null>}
     */
    async store(req, res, options = {}) {
        const clients = this.#clients;
        const channelConf = await this.#verifyChannel(req, options);
        if (channelConf !== null) {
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
        __log?.error?.('[SSE] Channel invalid, refuse sse request.');
        if (res && !res.headersSent) {
            res.status?.(403);
        }
        res?.end?.('Channel invalid.');
        return null;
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
 * @param {{ channel?: string, publicEntry?: boolean }} [options={}]
 */
export function storeSSE(req, res, options = {}) {
    return SSEStore.instance.store(req, res, options);
}

/**
 * 动态注册单个 SSE 频道（便于测试与扩展）
 * @param {SSEChannelConfig} channelConf
 */
export function registerSSEChannel(channelConf) {
    SSEStore.instance.registerChannel(channelConf);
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
 * 自动扫描并加载 `@/src/api/sse` 目录下的所有 SSE 频道配置文件
 * @returns {Promise<void>}
 */
export async function sseInitialize() {
    const disabledSSE = Array.from(__env.get("sse.disabled", []));
    const configs = {};
    return importFolderScripts("@/src/api/sse", true, (module, name) => {
        if (disabledSSE.includes(name)) return;
        const channelConf = module.default;
        const { channel, validator, ...ops } = channelConf;
        if (__isNotBlank(channel) && __isFunction(validator) && !(channel in configs)) {
            configs[channel] = { channel, validator, ...ops };
            __log?.info?.(`[SSE] Loaded sse configuration: ${channel}`);
        }
    }).then(() => SSEStore.instance.initialize(configs));
}
