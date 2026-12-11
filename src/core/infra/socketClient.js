import { getItem, setItem } from '#utils/objectUtil.js';

/**
 * WebSocket 客户端连接会话封装类
 * 支持不可变认证主体（req.actor）、可信 uid/clientId/deviceId 身份查询、
 * 幂等关闭与标准 RFC 6455 状态码透传
 */
export class SocketClient {
    /** @type {import('ws').WebSocket|null} 底层 WebSocket 连接实例 */
    #socket;

    /** @type {string} 所属频道标识名 */
    #channel;

    /** @type {string} 所属 WebSocket 路由路径 */
    #channelPath;

    /** @type {string} 客户端真实 IP 地址 */
    #realIp;

    /** @type {import('#types/routeTypes.d.ts').ApiActor|null} 可信请求主体 */
    #actor;

    /** @type {boolean} 是否在控制台打印消息载荷 */
    #printMessage;

    /** @type {boolean} 幂等关闭标记 */
    #closed = false;

    /** @type {Record<string, any>} 客户端会话自定义上下文存储字典 */
    #information = {};

    /**
     * @param {import('ws').WebSocket} socket - WebSocket 连接实例
     * @param {string} channel - 频道名称
     * @param {string} channelPath - 频道路由路径
     * @param {string} realIp - 客户端真实 IP 地址
     * @param {{ actor?: import('#types/routeTypes.d.ts').ApiActor | null, printMessage?: boolean }} [options={}]
     */
    constructor(socket, channel, channelPath, realIp, options = {}) {
        this.#socket = socket;
        this.#channel = channel;
        this.#channelPath = channelPath;
        this.#realIp = realIp;
        this.#actor = options.actor || null;
        this.#printMessage = Boolean(options.printMessage);
    }

    /**
     * 向当前客户端推送消息（支持字符串或 JSON 对象）
     * @param {string|object} message - 待推送的消息内容
     * @param {boolean} [ignorePrint] - 是否在日志中隐藏消息具体内容（默认遵循频道 printMessage 配置）
     */
    send(message, ignorePrint) {
        if (!this.#socket || this.#closed) return;
        let msg = '';
        if (typeof message === 'string') {
            msg = message;
        } else if (typeof message === 'object') {
            try {
                msg = 'JSONObject::' + JSON.stringify(message);
            } catch {
                return;
            }
        } else {
            return;
        }
        const shouldHidePayload = ignorePrint !== undefined ? Boolean(ignorePrint) : !this.#printMessage;
        __log?.info?.(`[Socket] ${this.#channelPath} ==> ${this.#realIp}${shouldHidePayload ? '' : (': ' + msg)}`);
        this.#socket.send(msg);
    }

    /**
     * 获取底层原生 WebSocket 连接
     * @returns {import('ws').WebSocket|null}
     */
    getSocket() {
        return this.#socket;
    }

    /**
     * 获取所属频道标识名
     * @returns {string}
     */
    getChannel() {
        return this.#channel;
    }

    /**
     * 获取客户端真实 IP
     * @returns {string}
     */
    getRealIp() {
        return this.#realIp;
    }

    /**
     * 获取当前连接认证主体（经 AuthEngine 校验注入）
     * @returns {import('#types/routeTypes.d.ts').ApiActor|null}
     */
    getActor() {
        return this.#actor;
    }

    /**
     * 获取已认证用户 ID（未登录态返回 null）
     * @returns {number|null}
     */
    getUid() {
        const uid = this.#actor?.uid;
        return Number.isInteger(uid) && uid > 0 ? uid : null;
    }

    /**
     * 获取已认证用户名（未登录态返回 null）
     * @returns {string|null}
     */
    getUname() {
        return this.#actor?.uname || null;
    }

    /**
     * 获取已认证客户端 ID
     * @returns {string|null}
     */
    getClientId() {
        return this.#actor?.clientId || null;
    }

    /**
     * 获取已认证设备 ID
     * @returns {string|null}
     */
    getDeviceId() {
        return this.#actor?.deviceId || null;
    }

    /**
     * 连接是否已关闭
     * @returns {boolean}
     */
    isClosed() {
        return this.#closed;
    }

    /**
     * 写入会话上下文扩展数据
     * @param {string} key - 键名
     * @param {any} value - 键值
     */
    setInfo(key, value) {
        setItem(this.#information, key, value);
        __log?.debug?.(`[Socket] Client[${this.#channel} : ${this.#realIp}] set info ${key} => `, value);
    }

    /**
     * 获取会话上下文扩展数据
     * @template T
     * @param {string} key - 键名
     * @param {T} [defaultValue] - 默认值
     * @returns {T}
     */
    getInfo(key, defaultValue) {
        const value = getItem(this.#information, key, defaultValue);
        __log?.debug?.(`[Socket] Client[${this.#channel} : ${this.#realIp}] get info ${key} => `, value);
        return value;
    }

    /**
     * 主动关闭并释放当前 WebSocket 连接（支持透传 RFC 6455 关闭码，幂等安全）
     * @param {number} [code=1000]
     * @param {string} [reason='']
     */
    close(code = 1000, reason = '') {
        if (this.#closed) return;
        this.#closed = true;
        const sock = this.#socket;
        this.#socket = null;
        try {
            sock?.close?.(code, reason);
        } catch {
            // 忽略已断开连接的二次关闭异常
        }
    }
}
