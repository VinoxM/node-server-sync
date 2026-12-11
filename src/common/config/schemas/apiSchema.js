import { z } from 'zod';
import { defineConfigSection, regexStringSchema } from '../defineConfigSection.js';

export default defineConfigSection({
    id: 'api',
    title: 'API 网关、限流与安全准入',
    description: '请求体上限、通信签名默认密钥、接口动态禁用、令牌桶限流与恶意 IP 封禁。',
    order: 20,
    prefix: 'api',
    fields: {
        requestBodyLimit: {
            schema: z.number().int().positive().default(2 * 1024 * 1024),
            typeLabel: 'expression<bytes>',
            description: '全局 POST/PUT 请求体最大字节数（支持 mathjs 表达式，默认 2MB）',
            hotReload: true,
            evaluator: true
        },
        defaultSecret: {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: '未显式声明 needSecret 路由使用的默认通信签名密钥',
            hotReload: true,
            sensitive: true
        },
        apiDisabled: {
            schema: z.array(regexStringSchema).default([]),
            typeLabel: 'regex[]',
            description: '全局禁用的 API 路径正则表达式列表',
            hotReload: true,
            regexList: true
        },
        allowHosts: {
            schema: z.array(z.string().min(1)).default([]),
            typeLabel: 'string[]',
            description: '全局允许访问来源 CIDR / 主机白名单（可选）',
            hotReload: true
        },
        authAuditMode: {
            schema: z.enum(['off', 'warn', 'strict']).default('strict'),
            typeLabel: "'off' | 'warn' | 'strict'",
            description: '路由启动期 Default Deny 鉴权审计模式（默认 strict 缺漏 needAuth 直接阻断启动，warn 仅打印告警）',
            hotReload: false
        },
        'tokenBucket.config.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否启用令牌桶限流器',
            hotReload: false
        },
        'tokenBucket.config.initSize': {
            schema: z.number().int().min(0).default(10),
            typeLabel: 'number',
            description: '令牌桶初始令牌数',
            hotReload: false
        },
        'tokenBucket.config.maxSize': {
            schema: z.number().int().positive().default(100),
            typeLabel: 'number',
            description: '令牌桶最大容量',
            hotReload: false
        },
        'tokenBucket.config.rate': {
            schema: z.number().positive().default(0.5),
            typeLabel: 'number',
            description: '令牌补充速率（个/秒）',
            hotReload: false
        },
        'tokenBucket.needToken': {
            schema: z.array(regexStringSchema).default([]),
            typeLabel: 'regex[]',
            description: '受令牌桶限流保护的接口路径匹配规则列表',
            hotReload: true,
            regexList: true
        },
        'ipBlocker.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否启用高频异常请求自动 IP 封禁',
            hotReload: false
        },
        'ipBlocker.maxInterval': {
            schema: z.number().int().positive().default(60 * 1000),
            typeLabel: 'expression<ms>',
            description: 'IP 请求频次滑动统计窗口（毫秒，默认 60s）',
            hotReload: false,
            evaluator: true
        },
        'ipBlocker.maxCount': {
            schema: z.number().int().positive().default(100),
            typeLabel: 'number',
            description: '单个统计窗口内允许的最大请求次数',
            hotReload: false
        },
        'ipBlocker.blockTime': {
            schema: z.number().int().positive().default(24 * 60 * 60 * 1000),
            typeLabel: 'expression<ms>',
            description: '触发封禁后的持续封锁时长（毫秒，默认 24h）',
            hotReload: false,
            evaluator: true
        },
        'ipBlocker.blockIgnore': {
            schema: z.array(regexStringSchema).default([]),
            typeLabel: 'regex[]',
            description: '免除 IP 封禁计数的白名单路径正则列表（如 /auth/avatar/*、/media/*）',
            hotReload: true,
            regexList: true
        }
    }
});
