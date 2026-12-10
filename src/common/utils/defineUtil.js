export { defineRoutes, defineGuard, defineInterceptor, definePlugin } from '#http';

/**
 * 定时任务定义辅助函数，用于提供统一的定时任务配置类型推导与 IDE 智能提示
 * @param {import('#types/scheduleTypes.d.ts').ScheduleJobConfig} jobConfig - 定时任务配置对象
 * @returns {import('#types/scheduleTypes.d.ts').ScheduleJobConfig} 原样返回定时任务配置对象
 */
export function defineScheduleJob(jobConfig) {
    return jobConfig;
}

/**
 * WebSocket 频道路由定义辅助函数，用于提供统一的 WebSocket 频道配置类型推导与 IDE 智能提示
 * @param {import('#types/socketTypes.d.ts').SocketChannelConfig} channelConfig - 频道配置对象
 * @returns {import('#types/socketTypes.d.ts').SocketChannelConfig} 原样返回频道配置对象
 */
export function defineSocketChannel(channelConfig) {
    return channelConfig;
}

/**
 * SSE 频道路由定义辅助函数，用于提供统一的 SSE 频道配置类型推导与 IDE 智能提示
 * @param {import('#types/socketTypes.d.ts').SSEChannelConfig} channelConfig - SSE 频道配置对象
 * @returns {import('#types/socketTypes.d.ts').SSEChannelConfig} 原样返回频道配置对象
 */
export function defineSSEChannel(channelConfig) {
    return channelConfig;
}

/**
 * MCP 模块声明辅助函数，用于提供统一的 MCP Server 模块配置类型推导与 IDE 智能提示
 * @param {import('#types/mcpTypes.d.ts').McpModuleConfig} mcpConfig - MCP 模块配置对象
 * @returns {import('#types/mcpTypes.d.ts').McpModuleConfig} 原样返回 MCP 模块配置对象
 */
export function defineMcpModule(mcpConfig) {
    return mcpConfig;
}