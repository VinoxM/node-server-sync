import { z } from 'zod';
import { defineConfigSection } from '../defineConfigSection.js';

export default defineConfigSection({
    id: 'schedule',
    title: '调度任务、实时推送与 MCP 网关',
    description: '定时任务启停与 Cron 覆盖、SSE / WebSocket 通道开关及 MCP 聚合网关配置。',
    order: 50,
    fields: {
        schedule: {
            schema: z.record(z.string(), z.object({
                enable: z.boolean().optional(),
                cron: z.string().min(1).optional()
            })).default({}),
            typeLabel: 'Record<jobKey, { enable?, cron? }>',
            description: '各定时任务启停开关与 Cron 表达式配置（按任务名动态索引，仅允许 enable / cron 子键）',
            hotReload: true,
            dynamicChildren: true,
            dynamicChildShape: {
                enable: {
                    schema: z.boolean().optional(),
                    typeLabel: 'boolean',
                    description: '是否启用该定时任务',
                    hotReload: true
                },
                cron: {
                    schema: z.string().min(1).optional(),
                    typeLabel: 'string<cron>',
                    description: '6 段或 5 段 node-schedule Cron 表达式',
                    hotReload: true
                }
            }
        },
        'sse.disabled': {
            schema: z.array(z.string().min(1)).default([]),
            typeLabel: 'string[]',
            description: '禁用的 SSE 通道名称列表（如 barrage）',
            hotReload: true
        },
        'socket.disabled': {
            schema: z.array(z.string().min(1)).default([]),
            typeLabel: 'string[]',
            description: '禁用的 WebSocket 频道名称列表',
            hotReload: false
        },
        'mcp.disabled': {
            schema: z.array(z.string().min(1)).default([]),
            typeLabel: 'string[]',
            description: '禁用的 MCP 模块名称列表',
            hotReload: false
        },
        'mcp.gateway.enable': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '是否启用统一 MCP 聚合网关',
            hotReload: false
        },
        'mcp.gateway.path': {
            schema: z.string().startsWith('/').default('/mcp'),
            typeLabel: 'string',
            description: 'MCP 聚合网关挂载路径',
            hotReload: false
        },
        'mcp.gateway.name': {
            schema: z.string().min(1).default('node-server-mcp'),
            typeLabel: 'string',
            description: 'MCP 聚合网关服务端名称标识',
            hotReload: false
        },
        'mcp.gateway.version': {
            schema: z.string().min(1).default('1.0.0'),
            typeLabel: 'string',
            description: 'MCP 聚合网关版本号',
            hotReload: false
        },
        'mcp.gateway.toolNameSeparator': {
            schema: z.string().min(1).default('_'),
            typeLabel: 'string',
            description: 'MCP 聚合网关工具命名空间分隔符',
            hotReload: false
        }
    }
});
