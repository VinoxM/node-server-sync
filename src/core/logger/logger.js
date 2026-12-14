import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import { evaluate } from 'mathjs';
import { dateFormatForLog } from '#utils/dateUtil.js';
import { Tracer } from '../infra/tracer.js';

export const DEFAULT_LOG_CHANNEL = 'default';
export const SCHEDULE_LOG_CHANNEL = 'schedule';
const CHANNEL_NAME_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

/**
 * 默认 Worker 异步日志落盘配置项
 */
const DEFAULT_WORKER_OPTIONS = Object.freeze({
    fileName: 'logger.log',
    maxFileSize: 1 * 1024 * 1024,
    maxFiles: 5,
    flushInterval: 2000
});

/**
 * 判断字符串是否为空白
 * @param {any} str - 待校验字符串
 * @returns {boolean}
 */
function isBlankString(str) {
    return str === undefined || str === null || typeof str !== 'string' || str.trim().length === 0;
}

/**
 * 解析正整数配置值（支持数字或 mathjs 数值表达式字符串，如 `1 * 1024 * 1024`）
 * @param {any} value
 * @param {number} fallback
 * @returns {number}
 */
function resolvePositiveInt(value, fallback) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value);
    }
    if (typeof value === 'string' && value.trim()) {
        try {
            const evaluated = evaluate(value.trim());
            if (typeof evaluated === 'number' && Number.isFinite(evaluated) && evaluated > 0) {
                return Math.floor(evaluated);
            }
        } catch {
            // 非法表达式回退默认值
        }
    }
    return fallback;
}

/**
 * 生成控制台当前时间前缀
 * @param {number} timestamp - 毫秒时间戳
 * @returns {string} 格式如 `[2026/09/02 12:00:00.000] `
 */
function generateLogNowFormat(timestamp) {
    const now = dateFormatForLog(timestamp);
    return `[${now}] `;
}

/**
 * 生成日志级别标准化前缀
 * @param {string} stdLevelPrefix
 * @returns {string}
 */
function generateStdLevelPrefix(stdLevelPrefix) {
    if (!isBlankString(stdLevelPrefix)) {
        return (stdLevelPrefix.endsWith(':') ? stdLevelPrefix : (stdLevelPrefix + ':')).toLocaleUpperCase();
    }
    return '';
}

/**
 * 生成控制台 TraceId 输出标识
 * @param {string} traceId - Trace 标识
 * @returns {string}
 */
function generateTraceStd(traceId) {
    if (isBlankString(traceId) || traceId === '-') {
        return '';
    }
    return ` [${traceId}]`;
}

/**
 * 日志级别模型类
 */
export class LoggerLevel {
    /** @type {LoggerLevel} 阈值专用关闭哨兵级别（不作为 `__log.off` 输出方法挂载） */
    static OFF = new LoggerLevel(-100, 'off');

    /** @type {{ ORIGIN: LoggerLevel, LOG: LoggerLevel, ERROR: LoggerLevel, WARN: LoggerLevel, INFO: LoggerLevel, DEBUG: LoggerLevel }} 预定义级别常量集合 */
    static instance = {
        ORIGIN: new LoggerLevel(-2, 'print'),
        LOG: new LoggerLevel(-1, 'log'),
        ERROR: new LoggerLevel(0, 'error'),
        WARN: new LoggerLevel(1, 'warn'),
        INFO: new LoggerLevel(2, 'info'),
        DEBUG: new LoggerLevel(3, 'debug')
    };

    /**
     * 将输入参数转换为标准 LoggerLevel 实例（支持 `off` / `error` / `warn` / `info` / `debug` 及数值）
     * @param {LoggerLevel|number|string} level - 级别入参
     * @param {LoggerLevel|null} [fallback=LoggerLevel.instance.INFO] - 无法解析时的回退值
     * @returns {LoggerLevel|null} 标准级别对象
     */
    static of(level, fallback = LoggerLevel.instance.INFO) {
        if (level instanceof LoggerLevel) {
            return level;
        }
        if (typeof level === 'number') {
            if (level === LoggerLevel.OFF.value) return LoggerLevel.OFF;
            return Object.values(LoggerLevel.instance).find(l => l.value === level) ?? fallback;
        }
        if (typeof level === 'string') {
            const normalized = level.trim().toLowerCase();
            if (!normalized) return fallback;
            if (normalized === LoggerLevel.OFF.label) return LoggerLevel.OFF;
            const byLabel = Object.values(LoggerLevel.instance).find(l => l.label === normalized);
            if (byLabel) return byLabel;
            if (/^-?\d+$/.test(normalized)) {
                const levelNum = parseInt(normalized, 10);
                if (levelNum === LoggerLevel.OFF.value) return LoggerLevel.OFF;
                return Object.values(LoggerLevel.instance).find(l => l.value === levelNum) ?? fallback;
            }
            return fallback;
        }
        return fallback;
    }

    /** @type {number} 级别数值优先级 */
    #value = 0;

    /** @type {string} 级别名称标识（用于挂载为全局方法名） */
    #label = 'log';

    /**
     * @param {number} value - 级别权重值
     * @param {string} label - 级别方法名称
     */
    constructor(value, label) {
        if (!Number.isInteger(value)) throw new Error(`LoggerLevel value must be integer.`);
        this.#value = value;
        if (isBlankString(label)) throw new Error(`LoggerLevel label cannot be blank.`);
        this.#label = label;
    }

    /** @returns {number} */
    get value() { return this.#value; }

    /** @returns {string} */
    get label() { return this.#label; }
}

/** @type {Map<LoggerLevel, (msgArr: any[], timestamp: number, stdPrefix: string, traceId: string) => void>} 控制台打印处理器映射表 */
const LOGGER_LEVEL_PRINTER = new Map([
    [LoggerLevel.instance.ORIGIN, (msgArr) => console.log(...msgArr)],
    [LoggerLevel.instance.LOG, (msgArr) => console.log(`>`, ...msgArr)],
    [LoggerLevel.instance.ERROR, (msgArr, timestamp, stdPrefix = '', traceId) => console.error(`${generateLogNowFormat(timestamp)}[${stdPrefix}ERROR]${generateTraceStd(traceId)}`, ...msgArr)],
    [LoggerLevel.instance.WARN, (msgArr, timestamp, stdPrefix = '', traceId) => console.warn(`${generateLogNowFormat(timestamp)}[${stdPrefix}WARN ]${generateTraceStd(traceId)}`, ...msgArr)],
    [LoggerLevel.instance.INFO, (msgArr, timestamp, stdPrefix = '', traceId) => console.log(`${generateLogNowFormat(timestamp)}[${stdPrefix}INFO ]${generateTraceStd(traceId)}`, ...msgArr)],
    [LoggerLevel.instance.DEBUG, (msgArr, timestamp, stdPrefix = '', traceId) => console.log(`${generateLogNowFormat(timestamp)}[${stdPrefix}DEBUG]${generateTraceStd(traceId)}`, ...msgArr)],
]);

/**
 * 单个日志级别实体包装类
 */
class Logger {
    /** @type {LoggerLevel} 日志级别 */
    #level;

    /** @type {((msgArr: any[], timestamp: number) => void)|undefined} 输出完成后的钩子回调 */
    #afterPrint;

    /** @type {string} 前缀 */
    #stdPrefix;

    /**
     * @param {LoggerLevel} level
     * @param {string} [stdPrefix='']
     * @param {(msgArr: any[], timestamp: number) => void} [afterPrint]
     */
    constructor(level, stdPrefix = '', afterPrint) {
        if (!(level instanceof LoggerLevel)) throw new Error(`Logger level must be LoggerLevel instance.`);
        this.#level = level;
        this.#stdPrefix = stdPrefix;
        this.setAfterPrint(afterPrint);
    }

    get level() {
        return this.#level;
    }

    get hasAfterPrint() {
        return typeof this.#afterPrint === 'function';
    }

    setAfterPrint(afterPrint) {
        if (!afterPrint) return;
        else if (typeof afterPrint !== 'function') throw new Error(`Logger afterPrint must be function.`);
        this.#afterPrint = afterPrint;
    }

    afterPrint(msgArr, timestamp) {
        this.#afterPrint?.(msgArr, timestamp);
    }
}

/**
 * 多级别、多通道日志调度与全局管理核心类
 * 支持按通道独立控制控制台输出级别与文件落盘级别（三层继承）、`off` 抑制以及非主通道 `ERROR` 镜像
 */
class LogHandler {
    /** @type {Map<LoggerLevel, Logger>} 级别到 Logger 实例映射字典 */
    #loggerMapping = new Map();

    /** @type {LoggerLevel} 全局默认日志级别 */
    #loggerLevel = LoggerLevel.instance.INFO;

    /** @type {LoggerLevel|null} 全局控制台输出级别（未配置时继承 `#loggerLevel`） */
    #consoleLevel = null;

    /** @type {LoggerLevel|null} 全局文件落盘级别（未配置时继承 `#loggerLevel`） */
    #fileLevel = null;

    /** @type {Map<string, { level: LoggerLevel|null, consoleLevel: LoggerLevel|null, fileLevel: LoggerLevel|null, mirrorError: boolean }>} 按通道覆写规则表 */
    #channelConfigs = new Map();

    /** @type {string} 最近一次生效配置签名（用于热更新去重打印） */
    #lastConfigSignature = '';

    /** @type {LogWorker} 异步日志文件落盘 Worker 调度器 */
    #logWorker = new LogWorker();

    /** @type {string} 日志级别全局前缀 */
    #stdLevelPrefix = '';

    /**
     * @param {LoggerLevel|number|string} loggerLevel - 初始日志级别
     * @param {string} [stdLevelPrefix=''] - 级别输出前缀
     */
    constructor(loggerLevel, stdLevelPrefix = '') {
        this.setLoggerLevel(loggerLevel, true);
        this.#stdLevelPrefix = generateStdLevelPrefix(stdLevelPrefix);
    }

    get loggerLevel() {
        return this.#loggerLevel.label;
    }

    /**
     * 将多种类型的消息入参格式化为字符串数组 (支持 Error 栈展开与 Object JSON 美化)
     * @param {any[]} message - 待格式化参数
     * @param {string} [lineBreaker='\n'] - 换行符
     * @returns {any[]}
     */
    #formatMessage(message, lineBreaker = '\n') {
        if (!message || message.length === 0) return [];
        return message.map((obj, index) => {
            if (obj === null || obj === undefined || typeof obj === 'number' || typeof obj === 'boolean') {
                return obj;
            }
            if (obj instanceof Error) {
                return (index > 0 ? lineBreaker : '') + (obj.stack || obj.message);
            }
            if (typeof obj === 'object') {
                try {
                    const json = JSON.stringify(obj, null, 2);
                    return (index > 0 ? lineBreaker : '') + json;
                } catch (err) {
                    return `[Object Unserializable: ${err.message}]`;
                }
            }
            if (typeof obj === 'string') {
                return obj.replace(/\n$/, '');
            }
            return String(obj);
        });
    }

    /**
     * 解析当前日志归属通道：优先 `Tracer.getLogChannel()`，其次 `JOB_` 前缀兜底 `schedule`，其余 `default`
     * @param {string} traceId
     * @returns {string}
     */
    #resolveChannel(traceId) {
        const ctxChannel = Tracer.getLogChannel();
        if (typeof ctxChannel === 'string' && CHANNEL_NAME_REGEX.test(ctxChannel)) {
            return ctxChannel;
        }
        if (typeof traceId === 'string' && traceId.startsWith('JOB_')) {
            return SCHEDULE_LOG_CHANNEL;
        }
        return DEFAULT_LOG_CHANNEL;
    }

    /**
     * 按三层继承链解析指定通道与目标（console / file）的生效日志级别阈值
     * - console: `channels.<ch>.consoleLevel` -> `channels.<ch>.level` -> `logger.consoleLevel` -> `logger.level`
     * - file:    `channels.<ch>.fileLevel`    -> `channels.<ch>.level` -> `logger.fileLevel`    -> `logger.level`
     * @param {string} channel
     * @param {'console'|'file'} target
     * @returns {LoggerLevel}
     */
    #resolveTargetLevel(channel, target) {
        const chCfg = this.#channelConfigs.get(channel);
        if (target === 'console') {
            return chCfg?.consoleLevel ?? chCfg?.level ?? this.#consoleLevel ?? this.#loggerLevel;
        }
        return chCfg?.fileLevel ?? chCfg?.level ?? this.#fileLevel ?? this.#loggerLevel;
    }

    /**
     * 判断非主通道是否开启 ERROR 镜像写入主通道（默认开启）
     * @param {string} channel
     * @returns {boolean}
     */
    #shouldMirrorError(channel) {
        if (channel === DEFAULT_LOG_CHANNEL) return false;
        const chCfg = this.#channelConfigs.get(channel);
        return chCfg?.mirrorError ?? true;
    }

    /**
     * 判断当前级别是否满足控制台输出阈值
     * @param {string} channel
     * @param {LoggerLevel} level
     * @param {any[]} message
     * @returns {boolean}
     */
    #shouldPrint(channel, level, message) {
        if (message.length === 0) return false;
        const threshold = this.#resolveTargetLevel(channel, 'console');
        return threshold.value >= level.value;
    }

    /**
     * 判断当前级别是否满足文件落盘阈值
     * @param {string} channel
     * @param {LoggerLevel} level
     * @param {any[]} message
     * @returns {boolean}
     */
    #shouldWriteFile(channel, level, message) {
        if (message.length === 0) return false;
        const threshold = this.#resolveTargetLevel(channel, 'file');
        return threshold.value >= level.value;
    }

    /**
     * 核心日志调度输出逻辑（按通道执行控制台分级打印、异步落盘分级路由、ERROR 镜像与钩子回调）
     * @param {LoggerLevel} level
     * @param {...any} message
     */
    #handleLog(level, ...message) {
        if (!message || message.length === 0) return;

        const traceId = Tracer.getTraceId();
        const channel = this.#resolveChannel(traceId);
        const printConsole = this.#shouldPrint(channel, level, message);
        const workerReady = this.#logWorker.ready;
        const writeFile = workerReady && this.#shouldWriteFile(channel, level, message);
        const mirrorToDefault = workerReady
            && channel !== DEFAULT_LOG_CHANNEL
            && level === LoggerLevel.instance.ERROR
            && this.#shouldMirrorError(channel)
            && this.#shouldWriteFile(DEFAULT_LOG_CHANNEL, level, message);
        const logger = this.#loggerMapping.get(level);
        const hasAfterPrint = Boolean(logger?.hasAfterPrint);

        // 快路径：控制台、文件落盘、镜像与后置钩子均未命中时直接跳过序列化开销
        if (!printConsole && !writeFile && !mirrorToDefault && !hasAfterPrint) {
            return;
        }

        const timestamp = Date.now();
        const msgArr = this.#formatMessage(message);

        if (printConsole) {
            LOGGER_LEVEL_PRINTER.get(level)?.(msgArr, timestamp, this.#stdLevelPrefix, traceId);
        }
        if (writeFile || mirrorToDefault) {
            const joined = msgArr.join(' ');
            if (writeFile) {
                this.#logWorker.log(level.label, joined, timestamp, traceId, channel);
            }
            if (mirrorToDefault) {
                this.#logWorker.log(level.label, `[Channel:${channel}] ${joined}`, timestamp, traceId, DEFAULT_LOG_CHANNEL);
            }
        }
        logger?.afterPrint(msgArr, timestamp);
    }

    /**
     * 构建当前运行期配置的可序列化快照与签名
     */
    getConfigSnapshot() {
        const channels = {};
        const sortedNames = Array.from(this.#channelConfigs.keys()).sort();
        for (const name of sortedNames) {
            const cfg = this.#channelConfigs.get(name);
            channels[name] = {
                level: cfg.level?.label ?? null,
                consoleLevel: cfg.consoleLevel?.label ?? null,
                fileLevel: cfg.fileLevel?.label ?? null,
                effectiveConsoleLevel: this.#resolveTargetLevel(name, 'console').label,
                effectiveFileLevel: this.#resolveTargetLevel(name, 'file').label,
                mirrorError: cfg.mirrorError
            };
        }
        return {
            level: this.#loggerLevel.label,
            consoleLevel: this.#consoleLevel?.label ?? null,
            fileLevel: this.#fileLevel?.label ?? null,
            effectiveConsoleLevel: this.#resolveTargetLevel(DEFAULT_LOG_CHANNEL, 'console').label,
            effectiveFileLevel: this.#resolveTargetLevel(DEFAULT_LOG_CHANNEL, 'file').label,
            channels
        };
    }

    /**
     * 初始化异步日志 Worker（兼容单文件名字符串与多通道配置对象）
     * @param {string} savePath - 存储路径
     * @param {string|Record<string, any>} [fileNameOrConfig='logger.log'] - 文件名或完整 logger 配置对象
     */
    initializeLoggerWorker(savePath, fileNameOrConfig = 'logger.log') {
        this.#logWorker.initialize(savePath, fileNameOrConfig, this.#stdLevelPrefix);
        Tracer.runClearly(() => {
            this.#handleLog(LoggerLevel.instance.DEBUG, `[LogHandler] Logger worker initialized (savePath=${savePath})`);
        });
    }

    /**
     * 应用完整日志配置（支持全局 level / consoleLevel / fileLevel 与 channels 按通道覆写热更新）
     * @param {Record<string, any>} [loggerConfig={}]
     * @param {boolean} [ignorePrint=false]
     */
    applyConfig(loggerConfig = {}, ignorePrint = false) {
        const cfg = (loggerConfig && typeof loggerConfig === 'object') ? loggerConfig : {};
        this.#loggerLevel = LoggerLevel.of(cfg.level, LoggerLevel.instance.INFO);
        this.#consoleLevel = cfg.consoleLevel !== undefined && cfg.consoleLevel !== null && cfg.consoleLevel !== ''
            ? LoggerLevel.of(cfg.consoleLevel, null)
            : null;
        this.#fileLevel = cfg.fileLevel !== undefined && cfg.fileLevel !== null && cfg.fileLevel !== ''
            ? LoggerLevel.of(cfg.fileLevel, null)
            : null;

        const nextChannels = new Map();
        if (cfg.channels && typeof cfg.channels === 'object') {
            for (const [rawName, rawChCfg] of Object.entries(cfg.channels)) {
                const name = String(rawName).trim();
                if (!CHANNEL_NAME_REGEX.test(name) || !rawChCfg || typeof rawChCfg !== 'object') {
                    continue;
                }
                nextChannels.set(name, {
                    level: rawChCfg.level !== undefined && rawChCfg.level !== null && rawChCfg.level !== ''
                        ? LoggerLevel.of(rawChCfg.level, null)
                        : null,
                    consoleLevel: rawChCfg.consoleLevel !== undefined && rawChCfg.consoleLevel !== null && rawChCfg.consoleLevel !== ''
                        ? LoggerLevel.of(rawChCfg.consoleLevel, null)
                        : null,
                    fileLevel: rawChCfg.fileLevel !== undefined && rawChCfg.fileLevel !== null && rawChCfg.fileLevel !== ''
                        ? LoggerLevel.of(rawChCfg.fileLevel, null)
                        : null,
                    mirrorError: typeof rawChCfg.mirrorError === 'boolean' ? rawChCfg.mirrorError : true
                });
            }
        }
        this.#channelConfigs = nextChannels;

        const snapshot = this.getConfigSnapshot();
        const signature = JSON.stringify(snapshot);
        const changed = signature !== this.#lastConfigSignature;
        this.#lastConfigSignature = signature;

        if (!ignorePrint && changed) {
            const channelSummary = Object.entries(snapshot.channels)
                .map(([ch, c]) => `${ch}(console=${c.effectiveConsoleLevel}, file=${c.effectiveFileLevel}, mirrorError=${c.mirrorError})`)
                .join(', ');
            const suffix = channelSummary ? `, channels=[${channelSummary}]` : '';
            Tracer.runClearly(() => {
                this.#handleLog(
                    LoggerLevel.instance.INFO,
                    `[LogHandler] Setup logger config: console=${snapshot.effectiveConsoleLevel}, file=${snapshot.effectiveFileLevel}${suffix}`
                );
            });
        }
    }

    /**
     * 设置当前生效的全局日志级别阈值（向下兼容单参数入口）
     * @param {LoggerLevel|number|string} loggerLevel - 日志级别
     * @param {boolean} [ignorePrint=false] - 是否忽略切换日志输出
     */
    setLoggerLevel(loggerLevel, ignorePrint = false) {
        this.#loggerLevel = LoggerLevel.of(loggerLevel, LoggerLevel.instance.INFO);
        const snapshot = this.getConfigSnapshot();
        this.#lastConfigSignature = JSON.stringify(snapshot);
        if (!ignorePrint) {
            Tracer.runClearly(() => {
                this.#handleLog(LoggerLevel.instance.INFO, `[LogHandler] Setup logger level: ${this.#loggerLevel.label}`);
            });
        }
    }

    /**
     * 注册指定级别的 Logger
     * @param {LoggerLevel} logLevel
     * @param {(msgArr: any[], timestamp: number) => void} [afterPrint]
     */
    registerLogger(logLevel, afterPrint) {
        this.#loggerMapping.set(logLevel, new Logger(logLevel, this.#stdLevelPrefix, afterPrint));
    }

    /**
     * 注册指定级别打印后的钩子回调
     * @param {LoggerLevel} logLevel
     * @param {(msgArr: any[], timestamp: number) => void} afterPrint
     */
    registerLoggerAfterPrint(logLevel, afterPrint) {
        const logger = this.#loggerMapping.get(logLevel);
        logger?.setAfterPrint?.(afterPrint);
    }

    /**
     * 将所有已注册的日志方法挂载到 globalThis 上的指定全局变量 (如 `__log`)
     * @param {string} propertyName - 全局属性名
     */
    registerGlobalProperty(propertyName) {
        if (isBlankString(propertyName)) return;
        const globalLog = {};
        this.#loggerMapping.forEach((logger, level) => {
            globalLog[level.label] = (...message) => this.#handleLog(level, ...message);
        });
        Object.assign(globalThis, { [propertyName]: Object.freeze(globalLog) });
    }

    /**
     * 获取面向当前 LogHandler 的本地日志函数集合（适用于隔离单元测试，不污染 globalThis）
     * @returns {Record<string, (...message: any[]) => void>}
     */
    createLoggerFacade() {
        const facade = {};
        this.#loggerMapping.forEach((_logger, level) => {
            facade[level.label] = (...message) => this.#handleLog(level, ...message);
        });
        return Object.freeze(facade);
    }

    /**
     * 强制刷新后台 Worker 所有活跃通道的缓冲区
     * @returns {Promise<any>}
     */
    async flush() {
        return this.#logWorker.flush();
    }

    /**
     * 获取后台 Worker 写入与轮转统计指标
     * @returns {Promise<any>}
     */
    async getStats() {
        return this.#logWorker.getStats();
    }

    /**
     * 关闭日志处理器与落盘 Worker
     * @returns {Promise<void>}
     */
    async close() {
        await this.#logWorker.close();
    }
}

/**
 * 主线程与后台单 Worker 多通道日志通信封装类
 */
class LogWorker {
    /** @type {Worker|null} Node.js 工作线程实例 */
    #worker = null;

    /** @type {Map<number, { resolve: Function, reject: Function }>} 消息响应等待 Promise 回调 Map */
    #pending = new Map();

    /** @type {number} 消息自增 ID */
    #messageId = 0;

    /** @type {boolean} 是否已初始化完毕 */
    #initialized = false;

    /** @type {Array<{ type: string, data: any, timestamp: number }>} 初始化前暂存消息的内存队列 */
    #buffer = [];

    /** @type {string} 级别前缀 */
    #levelPrefix = '';

    /** @type {boolean} 是否已经关闭 */
    #isClosed = false;

    /** @type {Promise<void>|null} 正在关闭中的 Promise 缓存 */
    #closePromise = null;

    constructor() {
    }

    get ready() {
        return this.#initialized && !this.#isClosed;
    }

    /**
     * 规范化传入 Worker 的通道落盘配置
     * @param {string|Record<string, any>} optionsOrFileName
     */
    #normalizeWorkerOptions(optionsOrFileName) {
        const opts = typeof optionsOrFileName === 'string'
            ? { fileName: optionsOrFileName }
            : (optionsOrFileName && typeof optionsOrFileName === 'object' ? optionsOrFileName : {});

        const fileName = !isBlankString(opts.fileName) ? String(opts.fileName).trim() : DEFAULT_WORKER_OPTIONS.fileName;
        const maxFileSize = resolvePositiveInt(opts.maxFileSize, DEFAULT_WORKER_OPTIONS.maxFileSize);
        const maxFiles = resolvePositiveInt(opts.maxFiles, DEFAULT_WORKER_OPTIONS.maxFiles);
        const flushInterval = resolvePositiveInt(opts.flushInterval, DEFAULT_WORKER_OPTIONS.flushInterval);

        const channels = {};
        if (opts.channels && typeof opts.channels === 'object') {
            for (const [rawName, rawChCfg] of Object.entries(opts.channels)) {
                const name = String(rawName).trim();
                if (!CHANNEL_NAME_REGEX.test(name) || !rawChCfg || typeof rawChCfg !== 'object') {
                    continue;
                }
                const chEntry = {};
                if (!isBlankString(rawChCfg.fileName)) {
                    chEntry.fileName = String(rawChCfg.fileName).trim();
                }
                if (rawChCfg.maxFileSize !== undefined && rawChCfg.maxFileSize !== null) {
                    chEntry.maxFileSize = resolvePositiveInt(rawChCfg.maxFileSize, maxFileSize);
                }
                if (rawChCfg.maxFiles !== undefined && rawChCfg.maxFiles !== null) {
                    chEntry.maxFiles = resolvePositiveInt(rawChCfg.maxFiles, maxFiles);
                }
                channels[name] = chEntry;
            }
        }

        return { fileName, maxFileSize, maxFiles, flushInterval, channels };
    }

    /**
     * 启动并初始化后台工作线程
     * @param {string} basePath - 日志目录
     * @param {string|Record<string, any>} [optionsOrFileName='logger.log'] - 文件名或 logger 配置对象
     * @param {string} [stdLevelPrefix=''] - 前缀
     */
    initialize(basePath, optionsOrFileName = 'logger.log', stdLevelPrefix = '') {
        if (this.#initialized || this.#isClosed) return;
        const folder = typeof globalThis.__join === 'function' ? globalThis.__join(basePath) : path.resolve(basePath);
        fs.existsSync(folder) || fs.mkdirSync(folder, { recursive: true });
        if (!fs.lstatSync(folder).isDirectory()) {
            throw new Error(`${folder} not a directory.`);
        }
        this.#levelPrefix = generateStdLevelPrefix(stdLevelPrefix);
        const normalized = this.#normalizeWorkerOptions(optionsOrFileName);
        this.#worker = new Worker(new URL('./logWorker.js', import.meta.url), {
            workerData: {
                basePath: folder,
                stdMaxLen: 5 + this.#levelPrefix.length,
                ...normalized
            }
        });
        this.#setupWorker();
        this.#initialized = true;
        this.#send('initialized');
        const buffered = this.#buffer.splice(0, this.#buffer.length);
        for (const b of buffered) {
            const { type, data, timestamp } = b;
            this.#post(type, data, timestamp);
        }
    }

    /**
     * 绑定 Worker 事件监听
     */
    #setupWorker() {
        const worker = this.#worker;
        worker.on('message', ({ id, type, data, error }) => {
            const callback = this.#pending.get(id);

            if (callback) {
                if (error) {
                    console.error(error);
                    callback.reject(new Error(error));
                } else {
                    callback.resolve(data);
                }
                this.#pending.delete(id);
            }

            if (type === 'rotate') {
                const chLabel = data?.channel ? `[${data.channel}] ` : '';
                console.log(`${chLabel}日志文件轮转: ${data.oldFile} -> ${data.newFile}`);
            }
        });
        worker.on('error', (error) => {
            console.error('Worker 错误:', error);
        });
        worker.on('exit', (code) => {
            if (code !== 0 && !this.#isClosed) {
                console.error(`Worker 停止，退出码: ${code}`);
            }
        });
    }

    /**
     * 向 Worker 发送异步指令并等待响应
     * @param {string} type - 指令类型
     * @param {any} data - 数据载荷
     * @param {number} timestamp - 时间戳
     * @returns {Promise<any>}
     */
    async #post(type, data, timestamp) {
        return new Promise((resolve, reject) => {
            const id = ++this.#messageId;
            this.#pending.set(id, { resolve, reject });

            this.#worker.postMessage({
                id,
                type,
                data: {
                    ...data,
                    timestamp
                }
            });
        });
    }

    /**
     * 发送指令（未就绪时自动先放入缓冲队列）
     * @param {string} type
     * @param {any} [data={}]
     * @param {number} [timestamp]
     * @returns {Promise<any>}
     */
    async #send(type, data = {}, timestamp) {
        timestamp ??= new Date().getTime();
        if (this.#initialized && !this.#isClosed) {
            return this.#post(type, data, timestamp);
        } else if (!this.#isClosed) {
            this.#buffer.push({ type, data, timestamp });
            return Promise.resolve();
        }
        return Promise.resolve();
    }

    /**
     * 触发全通道缓冲区刷盘
     * @returns {Promise<any>}
     */
    async flush() {
        if (!this.#worker || !this.#initialized || this.#isClosed) return;
        return this.#post('flush', {}, Date.now());
    }

    /**
     * 获取 Worker 运行指标
     * @returns {Promise<any>}
     */
    async getStats() {
        if (!this.#worker || !this.#initialized || this.#isClosed) return null;
        return this.#post('stats', {}, Date.now());
    }

    /**
     * 提交一条日志到 Worker 异步写入
     * @param {string} logLevel - 级别
     * @param {string} message - 内容
     * @param {number} timestamp - 时间戳
     * @param {string} traceId - TraceId
     * @param {string} [channel='default'] - 日志通道名
     * @returns {Promise<any>}
     */
    async log(logLevel, message, timestamp, traceId, channel = DEFAULT_LOG_CHANNEL) {
        return this.#send('log', {
            channel,
            message,
            level: this.#levelPrefix + logLevel,
            traceId
        }, timestamp);
    }

    /**
     * 关闭 Worker 并等待所有通道最终刷盘完成（具备幂等性，支持并发与多次重复调用）
     * @returns {Promise<void>}
     */
    async close() {
        if (this.#isClosed) {
            return this.#closePromise ?? Promise.resolve();
        }
        this.#isClosed = true;
        this.#initialized = false;
        if (!this.#worker) {
            this.#closePromise = Promise.resolve();
            return this.#closePromise;
        }
        const worker = this.#worker;
        this.#closePromise = (async () => {
            try {
                await new Promise((resolve, reject) => {
                    const id = ++this.#messageId;
                    this.#pending.set(id, { resolve, reject });
                    worker.postMessage({
                        id,
                        type: 'close',
                        data: { timestamp: Date.now() }
                    });
                });
            } finally {
                await worker.terminate().catch(() => {});
                this.#worker = null;
                this.#pending.clear();
            }
        })();
        return this.#closePromise;
    }
}

export const LOGGER_LEVEL = Object.freeze(LoggerLevel.instance);
export const LOGGER_LEVEL_OFF = LoggerLevel.OFF;
export default LogHandler;
