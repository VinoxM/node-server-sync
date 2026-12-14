import LogHandler, { LOGGER_LEVEL } from "./logger.js";
import { ContextSubscribe } from "#core/context/subscribe.js";

/** @type {LogHandler} 全局日志处理器单例 */
const logHandler = new LogHandler(LOGGER_LEVEL.INFO);

/** @type {ContextSubscribe|null} 日志配置热更新订阅器 */
let loggerConfigSubscribe = null;

/**
 * 注册各级别日志输出函数并挂载到全局变量 `__log`
 * @param {import('./logger.js').LoggerLevel|string|number} [loggerLevel] - 可选的初始日志级别
 */
export function registerLogger(loggerLevel) {
    if (loggerLevel !== undefined && loggerLevel !== null) {
        logHandler.setLoggerLevel(loggerLevel);
    }
    logHandler.registerLogger(LOGGER_LEVEL.ORIGIN);
    logHandler.registerLogger(LOGGER_LEVEL.LOG);
    logHandler.registerLogger(LOGGER_LEVEL.ERROR);
    logHandler.registerLogger(LOGGER_LEVEL.WARN);
    logHandler.registerLogger(LOGGER_LEVEL.INFO);
    logHandler.registerLogger(LOGGER_LEVEL.DEBUG);
    logHandler.registerGlobalProperty('__log');
}

/**
 * 启动异步日志落盘 Worker 工作线程（单 Worker 多通道 + 自动文件轮转）
 * @param {string} savePath - 日志文件存储根目录
 * @param {string|Record<string, any>} [loggerConfig='logger.log'] - 完整 logger 配置对象或单文件名
 */
export function setupLoggerWorker(savePath, loggerConfig = 'logger.log') {
    logHandler.initializeLoggerWorker(savePath, loggerConfig);
}

/**
 * 应用完整日志级别与通道配置（支持热更新 consoleLevel / fileLevel / mirrorError）
 * @param {Record<string, any>} [loggerConfig={}]
 * @param {boolean} [ignorePrint=false]
 */
export function setupLoggerConfig(loggerConfig = {}, ignorePrint = false) {
    logHandler.applyConfig(loggerConfig, ignorePrint);
}

/**
 * 订阅全局环境配置刷新事件（覆盖 K3s ConfigMap 热重载与手动 reloadApplicationContext）
 */
export function subscribeLoggerConfig() {
    if (loggerConfigSubscribe) return;
    loggerConfigSubscribe = new ContextSubscribe('Logger', () => {
        setupLoggerConfig(__env.get('logger', {}));
    });
}

/**
 * 动态调整全局日志过滤输出级别（向下兼容单参数入口）
 * @param {import('./logger.js').LoggerLevel|string|number} [loggerLevel=LOGGER_LEVEL.INFO] - 目标日志级别
 */
export function setupLoggerLevel(loggerLevel = LOGGER_LEVEL.INFO) {
    logHandler.setLoggerLevel(loggerLevel);
}

/**
 * 获取当前日志通道级别配置快照
 */
export function getLoggerConfigSnapshot() {
    return logHandler.getConfigSnapshot();
}

/**
 * 获取后台日志 Worker 写入与轮转统计
 */
export async function getLoggerStats() {
    return logHandler.getStats();
}

/**
 * 优雅销毁日志器（清空并等待全通道异步日志落盘完成）
 * @returns {Promise<void>}
 */
export async function destroyLogger() {
    loggerConfigSubscribe?.destroy();
    loggerConfigSubscribe = null;
    await logHandler.close();
}
