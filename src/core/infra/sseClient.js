import { getRequestRealIp, resolveStreamMessage } from '#utils/requestUtil.js';
import { ContextSubscribe } from '../context/subscribe.js';

/**
 * Server-Sent Events (SSE) 服务端推送客户端连接会话
 * 继承自 `ContextSubscribe`，支持配置热刷新联动、心跳保活、可信用户身份上下文、
 * 同步/异步写入过滤校验、标准 SSE `id:` 帧与事件推送
 */
export class SSEClient extends ContextSubscribe {
    /** @type {string} 客户端真实 IP 地址 */
    #realIp;

    /** @type {string} 连接用户名（优先取已鉴权 req.userInfo.uname，回落 query.uname 或 'default'） */
    #uname;

    /** @type {{ uid: number, uname: string, clientId: string, deviceId: string } | null} 可信认证用户上下文 */
    #userInfo = null;

    /** @type {Map<string, any>} 连接自定义元数据（如订阅的逻辑频道集合） */
    #meta = new Map();

    /** @type {boolean} 是否使用标准 UTF-8 明文 SSE data 帧（false 时沿用旧版 resolveStreamMessage base64 编码） */
    #rawData = false;

    /** @type {boolean} 幂等关闭标记 */
    #closed = false;

    /** @type {import('express').Request} 原生 HTTP Request 实例 */
    #request;

    /** @type {import('express').Response} 原生 HTTP Response 实例 */
    #response;

    /** @type {(() => void)|null} 连接关闭完成回调函数 */
    #onClosed = null;

    /** @type {NodeJS.Timeout|null} SSE 心跳定时器 (30s) */
    #keepalive = null;

    /** @type {((client: SSEClient, query: any) => void|Promise<void>)|null} 建立连接成功回调 */
    #onConnected = null;

    /** @type {((client: SSEClient) => void)|null} 断开连接回调 */
    #onDisconnected = null;

    /** @type {(query: any, opts: any, client: SSEClient) => boolean|Promise<boolean>} 写入权限/过滤校验判断函数 */
    #canWrite = () => true;

    /**
     * @param {import('express').Request} request - HTTP Request
     * @param {import('express').Response} response - HTTP Response
     * @param {Object} [options={}] - 配置选项
     * @param {string} options.channel - SSE 频道名称
     * @param {(client: SSEClient, query: any) => void|Promise<void>} [options.onConnected] - 客户端成功连接回调
     * @param {(client: SSEClient) => void} [options.onConfigurationRefreshed] - 全局配置刷新联动回调
     * @param {(client: SSEClient) => void} [options.onDisconnected] - 断开连接回调
     * @param {(query: any, opts: any, client: SSEClient) => boolean|Promise<boolean>} [options.canWrite] - 事件写入判定函数
     */
    constructor(request, response, options = {}) {
        const {
            channel,
            rawData = false,
            onConnected = null,
            onConfigurationRefreshed = null,
            onDisconnected = null,
            canWrite
        } = options;
        super(`SSE-${channel}`, () => onConfigurationRefreshed?.(this));
        this.#rawData = Boolean(rawData);
        if (typeof canWrite === 'function') this.#canWrite = canWrite;
        this.#request = request;
        this.#response = response;
        this.#onConnected = onConnected;
        this.#onDisconnected = onDisconnected;
        this.#initialize();
    }

    /**
     * 初始化 SSE 响应头、用户上下文、心跳定时器并绑定断开监听
     */
    #initialize() {
        this.#realIp = getRequestRealIp(this.#request);
        const authUser = this.#request?.userInfo;
        if (authUser && Number(authUser.id) > 0) {
            this.#userInfo = {
                uid: Number(authUser.id),
                uname: String(authUser.uname || '').trim(),
                clientId: String(authUser.clientId || '').trim(),
                deviceId: String(authUser.deviceId || '').trim()
            };
        }
        this.#uname = this.#userInfo?.uname || this.#request?.query?.uname || 'default';
        this.#response?.setHeader('Content-Type', 'text/event-stream');
        this.#response?.setHeader('Cache-Control', 'no-cache');
        this.#response?.setHeader('Connection', 'keep-alive');
        this.#response?.setHeader('Access-Control-Allow-Origin', '*');
        this.#response?.setHeader('X-Accel-Buffering', 'no');
        this.#response?.flushHeaders?.();
        this.#setupKeepalive();
        this.#request?.on?.('close', () => {
            this.close();
        });
        this.emitEvent('connect', '');
        if (__isFunction(this.#onConnected)) {
            Promise.resolve(this.#onConnected(this, this.#request?.query)).catch((err) => {
                __log?.warn?.('[SSE] onConnected callback error:', err?.message || err);
            });
        }
    }

    /**
     * 启动 30 秒 SSE 协议心跳包定时发送
     */
    #setupKeepalive() {
        this.#clearKeepalive();
        this.#keepalive = setInterval(() => {
            if (!this.#closed) {
                this.#response?.write(': keep-alive\n\n');
            }
        }, 30000);
        this.#keepalive?.unref?.();
    }

    /**
     * 清除心跳定时器
     */
    #clearKeepalive() {
        if (this.#keepalive !== null) {
            clearInterval(this.#keepalive);
            this.#keepalive = null;
        }
    }

    /**
     * 实际将 SSE 帧写入 HTTP 响应流
     * @param {string} event
     * @param {any} message
     * @param {string|number|null} [eventId]
     */
    #writeEventFrame(event, message, eventId = null) {
        if (this.#closed) return;
        if (eventId !== undefined && eventId !== null && String(eventId).trim() !== '') {
            this.#response?.write(`id: ${eventId}\n`);
        }
        this.#response?.write(`event: ${event}\n`);
        if (this.#rawData) {
            const payload = message === undefined || message === null
                ? ''
                : (typeof message === 'string' ? message : JSON.stringify(message));
            const lines = String(payload).split(/\r?\n/);
            for (const line of lines) {
                this.#response?.write(`data: ${line}\n`);
            }
            this.#response?.write('\n');
            return;
        }
        const msgArr = resolveStreamMessage(message);
        for (const msg of msgArr) {
            this.#response?.write(msg);
        }
    }

    /** 获取客户端真实 IP 地址 */
    getRealIp() {
        return this.#realIp;
    }

    /** 获取连接用户名 */
    getUname() {
        return this.#uname;
    }

    /** 获取可信认证用户 ID（未登录返回 0） */
    getUid() {
        return this.#userInfo?.uid || 0;
    }

    /** 获取可信认证客户端标识 */
    getClientId() {
        return this.#userInfo?.clientId || '';
    }

    /** 获取可信认证设备标识 */
    getDeviceId() {
        return this.#userInfo?.deviceId || '';
    }

    /** 获取可信认证用户上下文快照 */
    getUserInfo() {
        return this.#userInfo ? { ...this.#userInfo } : null;
    }

    /** 获取原始 HTTP 请求对象 */
    getRequest() {
        return this.#request;
    }

    /** 写入连接自定义元数据 */
    setMeta(key, value) {
        this.#meta.set(key, value);
    }

    /** 读取连接自定义元数据 */
    getMeta(key, defaultValue = undefined) {
        return this.#meta.has(key) ? this.#meta.get(key) : defaultValue;
    }

    /** 判断当前连接是否已关闭 */
    isClosed() {
        return this.#closed;
    }

    /**
     * 设置连接关闭时的回调
     * @param {() => void} func - 回调函数
     */
    setupOnClosed(func) {
        this.#onClosed = func;
    }

    /**
     * 向当前 SSE 客户端发送纯数据消息 (默认无 event 字段)
     * @param {any} message - 待发送的数据内容
     */
    sendMessage(message) {
        if (this.#closed) return;
        const msgArr = resolveStreamMessage(message);
        for (const msg of msgArr) {
            this.#response?.write(msg);
        }
    }

    /**
     * 向当前 SSE 客户端发送带事件类型与可选 id 帧的消息（兼容同步与异步 canWrite）
     * @param {string} event - 事件类型名 (如 'connect', 'message', 'update')
     * @param {any} message - 消息数据
     * @param {any} [opts] - 透传给 canWrite 的选项参数（支持 opts.eventId / opts.skipCanWrite）
     * @returns {boolean|Promise<boolean>}
     */
    emitEvent(event, message, opts) {
        if (this.#closed) return false;
        const eventId = opts?.eventId ?? null;
        const shouldCheck = opts !== undefined && !opts?.skipCanWrite;
        if (shouldCheck) {
            if (!this.#canWrite) return false;
            const verdict = this.#canWrite(this.#request?.query, opts, this);
            if (verdict && typeof verdict.then === 'function') {
                return verdict.then((allowed) => {
                    if (!allowed || this.#closed) return false;
                    this.#writeEventFrame(event, message, eventId);
                    return true;
                }).catch((err) => {
                    __log?.warn?.('[SSE] Async canWrite check failed:', err?.message || err);
                    return false;
                });
            }
            if (!verdict) return false;
        }
        this.#writeEventFrame(event, message, eventId);
        return true;
    }

    /**
     * 幂等关闭 SSE 响应流并清理资源与订阅
     */
    close() {
        if (this.#closed) return;
        this.#closed = true;
        this.destroy();
        this.#clearKeepalive();
        try {
            this.#response?.end?.();
            if (__isFunction(this.#onClosed)) {
                this.#onClosed();
            }
            if (__isFunction(this.#onDisconnected)) {
                this.#onDisconnected(this);
            }
        } catch (ignored) {
            __log?.error?.(ignored);
        }
    }
}
