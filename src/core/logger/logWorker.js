import { workerData, parentPort } from 'worker_threads';
import fs from 'fs';
import path from 'path';

const DEFAULT_CHANNEL = 'default';
const CHANNEL_NAME_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

/**
 * 判断字符串是否非空
 * @param {any} str - 目标字符串
 * @returns {boolean}
 */
function isNotBlank(str) {
    return str !== null && str !== undefined && ("" + str).trim() !== "";
}

/**
 * 字符左侧补齐
 * @param {any} str - 原始文本
 * @param {number} [maxLength=2] - 目标长度
 * @param {string} [fillString='0'] - 填充字符
 * @returns {string}
 */
function padStart(str, maxLength = 2, fillString = '0') {
    return (str + "").padStart(maxLength, fillString);
}

/**
 * 字符右侧补齐
 * @param {any} str - 原始文本
 * @param {number} [maxLength=2] - 目标长度
 * @param {string} [fillString='0'] - 填充字符
 * @returns {string}
 */
function padEnd(str, maxLength = 2, fillString = '0') {
    return (str + "").padEnd(maxLength, fillString);
}

/**
 * 归一化正整数参数
 * @param {any} val
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveInt(val, fallback) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.floor(val);
    }
    return fallback;
}

/**
 * 归一化通道名称（非法字符统一回退为 default）
 * @param {any} channel
 * @returns {string}
 */
function normalizeChannelName(channel) {
    if (typeof channel === 'string') {
        const trimmed = channel.trim();
        if (CHANNEL_NAME_REGEX.test(trimmed)) {
            return trimmed;
        }
    }
    return DEFAULT_CHANNEL;
}

/**
 * 校验并解析安全的单文件名（禁止路径分隔符与父目录穿越）
 * @param {string} channel
 * @param {any} rawFileName
 * @param {string} defaultFileName
 * @returns {string}
 */
function resolveSafeFileName(channel, rawFileName, defaultFileName) {
    const fallback = channel === DEFAULT_CHANNEL ? defaultFileName : `${channel}.log`;
    if (!isNotBlank(rawFileName)) {
        return fallback;
    }
    const candidate = String(rawFileName).trim();
    if (
        candidate === '.'
        || candidate === '..'
        || candidate.includes('/')
        || candidate.includes('\\')
        || candidate.includes('..')
        || path.basename(candidate) !== candidate
    ) {
        return fallback;
    }
    return candidate;
}

/**
 * 日期格式化工具
 * @param {Date} d - 日期对象
 * @param {string} [formatStr] - 格式化模板
 * @param {boolean} [is30Hours=false] - 是否采用 30 小时制
 * @returns {string}
 */
function dateFormat(d, formatStr, is30Hours = false) {
    const dateCopy = new Date(d.getTime());
    const flag = is30Hours && dateCopy.getHours() < 6;
    const date = flag ? new Date(dateCopy.setDate(dateCopy.getDate() - 1)) : dateCopy;
    const year = date.getFullYear();
    const month = padStart(date.getMonth() + 1);
    const day = padStart(date.getDate());
    const hours = padStart(flag ? (date.getHours() + 24) : date.getHours());
    const minutes = padStart(date.getMinutes());
    const seconds = padStart(date.getSeconds());
    const millSeconds = padStart(date.getMilliseconds(), 3);
    let format = isNotBlank(formatStr) ? formatStr : "yyyy-MM-dd HH:mm:ss.ms";
    return format.replace("yyyy", year)
        .replace("MM", month)
        .replace("dd", day)
        .replace("HH", hours)
        .replace("mm", minutes)
        .replace("ss", seconds)
        .replace("ms", millSeconds);
}

/**
 * 格式化日志输出专用时间字符串 (yyyy/MM/dd HH:mm:ss.ms)
 * @param {Date|number} [d] - 时间对象或毫秒数
 * @returns {string}
 */
function dateFormatForLog(d) {
    const date = d ? new Date(d) : new Date();
    return dateFormat(date, "yyyy/MM/dd HH:mm:ss.ms");
}

/**
 * 将日志结构体转换为单行格式化字符串
 * @param {{ timestamp: number, level: string, message: string, traceId?: string }} logEntry - 日志记录
 * @param {number} [stdMaxLen=5] - 级别标签对齐宽度
 * @returns {string}
 */
function convertLogMessage({ timestamp, level, message, traceId }, stdMaxLen = 5) {
    let str = '';
    const traceStr = traceId && traceId !== '-' ? ` [${traceId}]` : '';
    switch (level) {
        case 'origin':
            str = message;
            break;
        case 'print':
            str = `[${dateFormatForLog(timestamp)}] >${traceStr} ${message}`;
            break;
        case 'initialized':
            str = `\r\n ------ Started: ${dateFormatForLog(timestamp)} ------ \r\n`;
            break;
        case 'closed':
            str = `\r\n ------ Stopped: ${dateFormatForLog(timestamp)} ------ \r\n`;
            break;
        default:
            str = `[${dateFormatForLog(timestamp)}] [${padEnd(String(level).toLocaleUpperCase(), stdMaxLen, ' ')}]${traceStr} ${message}`;
    }
    return str;
}

/**
 * 单文件异步日志落盘处理器（负责缓冲写入与按体积滚动轮转）
 */
class AdvancedLogger {
    /** @type {string} 所属通道名 */
    #channel;

    /** @type {string} 目标日志文件绝对路径 */
    #logFile;

    /** @type {number} 单个日志文件最大字节数上限 (超出触发轮转) */
    #maxFileSize;

    /** @type {number} 最大历史轮转文件保留个数 */
    #maxFiles;

    /** @type {number} 缓冲区定期刷盘间隔时间 (毫秒) */
    #flushInterval;

    /** @type {Array<{ timestamp: number, level: string, message: string, traceId?: string }>} 内存日志待写缓冲区 */
    #buffer = [];

    /** @type {{ logsWritten: number, bytesWritten: number, rotations: number }} 运行统计计数器 */
    #stats;

    /** @type {boolean} 是否已初始化 */
    #initialized = false;

    /** @type {NodeJS.Timeout|null} 定时刷盘定时器 */
    #flushTimer = null;

    /** @type {number} 日志级别右填充宽度 */
    #stdMaxLen = 5;

    /**
     * @param {Object} options - 初始化选项
     * @param {string} [options.channel='default'] - 通道名称
     * @param {string} options.basePath - 存储目录
     * @param {string} options.fileName - 文件名
     * @param {number} options.maxFileSize - 单文件最大大小
     * @param {number} options.maxFiles - 最大历史文件数
     * @param {number} options.flushInterval - 刷盘间隔 (毫秒)
     * @param {number} options.stdMaxLen - 级别对齐宽度
     */
    constructor(options) {
        const { fileName, stdMaxLen, channel = DEFAULT_CHANNEL } = options;
        this.#channel = channel;
        this.#logFile = path.join(options.basePath, fileName);
        this.#stdMaxLen = stdMaxLen;
        this.#maxFileSize = options.maxFileSize;
        this.#maxFiles = options.maxFiles;
        this.#flushInterval = options.flushInterval;
        this.#stats = {
            logsWritten: 0,
            bytesWritten: 0,
            rotations: 0
        };
        this.#initialize();
    }

    async #initialize() {
        this.#startFlushTimer();
        this.#initialized = true;
    }

    /**
     * 写入一条日志到缓冲区，缓冲区超过 1000 条时自动触发即时刷盘
     * @param {string|null} message - 日志内容
     * @param {string} level - 日志级别
     * @param {number} [timestamp] - 时间戳
     * @param {string} [traceId='-'] - TraceId
     * @returns {Promise<void>}
     */
    async log(message, level, timestamp, traceId = '-') {
        const entry = {
            timestamp: timestamp ?? new Date().getTime(),
            level,
            message,
            traceId
        };
        this.#buffer.push(entry);
        if (this.#buffer.length > 1000) {
            await this.flush();
        }
    }

    /**
     * 强制将内存缓冲区中的日志批量写入磁盘
     * @returns {Promise<void>}
     */
    async flush() {
        if (this.#buffer.length === 0) return;
        const entries = this.#buffer.splice(0, this.#buffer.length);
        const content = entries.map(o => convertLogMessage(o, this.#stdMaxLen)).join('\r\n') + '\r\n';
        try {
            const dir = path.dirname(this.#logFile);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            fs.appendFileSync(this.#logFile, content);
            this.#stats.logsWritten += entries.length;
            this.#stats.bytesWritten += Buffer.byteLength(content);
            await this.#checkAndRotate();
        } catch (error) {
            this.#buffer.unshift(...entries);
            throw error;
        }
    }

    /**
     * 检查当前日志文件大小并在超限时触发文件滚动
     * @returns {Promise<void>}
     */
    async #checkAndRotate() {
        try {
            const stats = fs.statSync(this.#logFile);
            if (stats.size > this.#maxFileSize) {
                await this.#rotateLog();
            }
        } catch (error) {
        }
    }

    /**
     * 滚动轮转日志文件 (如 logger.log -> logger.1.log -> logger.2.log)
     * @returns {Promise<void>}
     */
    async #rotateLog() {
        const ext = path.extname(this.#logFile);
        const base = path.basename(this.#logFile, ext);
        const dir = path.dirname(this.#logFile);
        for (let i = this.#maxFiles - 1; i > 0; i--) {
            const oldFile = path.join(dir, `${base}.${i}${ext}`);
            const newFile = path.join(dir, `${base}.${i + 1}${ext}`);
            if (fs.existsSync(oldFile)) {
                fs.renameSync(oldFile, newFile);
            }
        }
        const firstBackup = path.join(dir, `${base}.1${ext}`);
        fs.renameSync(this.#logFile, firstBackup);
        this.#stats.rotations++;
        parentPort.postMessage({
            type: 'rotate',
            data: {
                channel: this.#channel,
                oldFile: this.#logFile,
                newFile: firstBackup
            }
        });
    }

    /**
     * 启动定时刷盘定时器
     */
    #startFlushTimer() {
        this.#clearFlushTimer();
        this.#flushTimer = setInterval(async () => {
            try {
                await this.flush();
            } catch (error) {
                console.error(`[LogWorker:${this.#channel}] 定时刷新失败:`, error);
            }
        }, this.#flushInterval);
    }

    /**
     * 清除定时刷盘定时器
     */
    #clearFlushTimer() {
        if (this.#flushTimer) {
            clearInterval(this.#flushTimer);
            this.#flushTimer = null;
        }
    }

    /**
     * 获取当前通道写入统计指标
     * @returns {{ channel: string, filePath: string, logsWritten: number, bytesWritten: number, rotations: number, bufferSize: number, initialized: boolean }}
     */
    getStats() {
        return {
            channel: this.#channel,
            filePath: this.#logFile,
            ...this.#stats,
            bufferSize: this.#buffer.length,
            initialized: this.#initialized
        };
    }

    /**
     * 停止定时器并完成最后一次刷盘
     * @returns {Promise<void>}
     */
    async close() {
        this.#clearFlushTimer();
        await this.flush();
    }
}

/**
 * 单 Worker 多通道日志落盘管理器
 * 为每个业务通道按需懒创建独立的 `AdvancedLogger`，支持独立文件名与轮转配额，统一管理刷盘与优雅退出
 */
class ChannelLoggerManager {
    /** @type {string} 日志根目录 */
    #basePath;

    /** @type {string} 默认通道文件名 */
    #defaultFileName;

    /** @type {number} 默认单文件上限 */
    #defaultMaxFileSize;

    /** @type {number} 默认历史轮转份数 */
    #defaultMaxFiles;

    /** @type {number} 刷盘间隔 */
    #flushInterval;

    /** @type {number} 级别对齐宽度 */
    #stdMaxLen;

    /** @type {Record<string, { fileName?: string, maxFileSize?: number, maxFiles?: number }>} 预置通道配置映射 */
    #channelConfigs;

    /** @type {Map<string, AdvancedLogger>} 活跃通道实例集合 */
    #loggers = new Map();

    /**
     * @param {Object} options
     */
    constructor(options) {
        this.#basePath = options.basePath;
        this.#defaultFileName = resolveSafeFileName(DEFAULT_CHANNEL, options.fileName, 'logger.log');
        this.#defaultMaxFileSize = normalizePositiveInt(options.maxFileSize, 1 * 1024 * 1024);
        this.#defaultMaxFiles = normalizePositiveInt(options.maxFiles, 5);
        this.#flushInterval = normalizePositiveInt(options.flushInterval, 2000);
        this.#stdMaxLen = normalizePositiveInt(options.stdMaxLen, 5);
        this.#channelConfigs = (options.channels && typeof options.channels === 'object') ? options.channels : {};
    }

    /**
     * 获取或按需懒创建通道对应的落盘处理器（首次创建时自动写入 Started 标记）
     * @param {string} rawChannel
     * @param {number} [timestamp]
     * @returns {Promise<AdvancedLogger>}
     */
    async #getOrCreateLogger(rawChannel, timestamp) {
        const channel = normalizeChannelName(rawChannel);
        const existing = this.#loggers.get(channel);
        if (existing) {
            return existing;
        }

        const cfg = (this.#channelConfigs[channel] && typeof this.#channelConfigs[channel] === 'object')
            ? this.#channelConfigs[channel]
            : {};

        const fileName = resolveSafeFileName(channel, cfg.fileName, this.#defaultFileName);
        const maxFileSize = normalizePositiveInt(cfg.maxFileSize, this.#defaultMaxFileSize);
        const maxFiles = normalizePositiveInt(cfg.maxFiles, this.#defaultMaxFiles);

        const logger = new AdvancedLogger({
            channel,
            basePath: this.#basePath,
            fileName,
            maxFileSize,
            maxFiles,
            flushInterval: this.#flushInterval,
            stdMaxLen: this.#stdMaxLen
        });
        this.#loggers.set(channel, logger);
        await logger.log(null, 'initialized', timestamp);
        return logger;
    }

    /**
     * 初始化默认主通道（写入 Started 标记）
     * @param {number} [timestamp]
     */
    async initDefault(timestamp) {
        await this.#getOrCreateLogger(DEFAULT_CHANNEL, timestamp);
    }

    /**
     * 向指定通道追加一条日志
     * @param {string} channel
     * @param {string} message
     * @param {string} level
     * @param {number} [timestamp]
     * @param {string} [traceId='-']
     */
    async log(channel, message, level, timestamp, traceId = '-') {
        const logger = await this.#getOrCreateLogger(channel, timestamp);
        await logger.log(message, level, timestamp, traceId);
    }

    /**
     * 刷新全部活跃通道缓冲区
     */
    async flush() {
        for (const logger of this.#loggers.values()) {
            await logger.flush();
        }
    }

    /**
     * 获取全通道聚合统计信息
     */
    getStats() {
        let logsWritten = 0;
        let bytesWritten = 0;
        let rotations = 0;
        let bufferSize = 0;
        const channels = {};

        for (const [channel, logger] of this.#loggers.entries()) {
            const stat = logger.getStats();
            channels[channel] = stat;
            logsWritten += stat.logsWritten;
            bytesWritten += stat.bytesWritten;
            rotations += stat.rotations;
            bufferSize += stat.bufferSize;
        }

        return {
            logsWritten,
            bytesWritten,
            rotations,
            bufferSize,
            initialized: this.#loggers.size > 0,
            channels
        };
    }

    /**
     * 关闭所有活跃通道（写入 Stopped 标记、停止定时器并完成最终刷盘）
     * @param {number} [timestamp]
     */
    async close(timestamp) {
        for (const logger of this.#loggers.values()) {
            await logger.log(null, 'closed', timestamp);
            await logger.close();
        }
    }
}

const manager = new ChannelLoggerManager(workerData);

parentPort.on('message', async (message) => {
    try {
        switch (message.type) {
            case 'log':
                await manager.log(
                    message.data.channel,
                    message.data.message,
                    message.data.level,
                    message.data.timestamp,
                    message.data.traceId
                );
                parentPort.postMessage({
                    id: message.id,
                    type: 'log_success'
                });
                break;
            case 'flush':
                await manager.flush();
                parentPort.postMessage({
                    id: message.id,
                    type: 'flush_success'
                });
                break;
            case 'stats':
                parentPort.postMessage({
                    id: message.id,
                    type: 'stats',
                    data: manager.getStats()
                });
                break;
            case 'initialized':
                await manager.initDefault(message.data?.timestamp);
                parentPort.postMessage({
                    id: message.id,
                    type: 'initialized_success'
                });
                break;
            case 'close':
                await manager.close(message.data?.timestamp);
                parentPort.postMessage({
                    id: message.id,
                    type: 'closed'
                });
                parentPort.close();
                break;
        }
    } catch (error) {
        parentPort.postMessage({
            id: message.id,
            type: 'error',
            error: error.message
        });
    }
});
