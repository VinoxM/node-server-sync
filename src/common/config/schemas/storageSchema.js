import { z } from 'zod';
import { defineConfigSection, regexStringSchema } from '../defineConfigSection.js';

const minioBucketMappingSchema = z.object({
    bucket: z.string().min(1),
    category: z.array(z.string().min(1)).default([])
});

const minioClientItemSchema = z.object({
    label: z.string().min(1),
    hostname: z.string().min(1).optional(),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    username: z.string().min(1),
    password: z.string().min(1),
    expiry: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
    matcher: regexStringSchema.optional(),
    defaultBucket: z.string().min(1).optional(),
    bucketMapping: z.array(minioBucketMappingSchema).optional()
});

export default defineConfigSection({
    id: 'storage',
    title: '对象存储、向量库、SSH 与下载器',
    description: 'MinIO 多集群客户端、Qdrant 向量库、SSH 远端执行节点、Aria2 与 qBittorrent RPC 配置。',
    order: 40,
    fields: {
        'minio.defaultLabel': {
            schema: z.string().min(1).default('default'),
            typeLabel: 'string',
            description: '未命中路径 matcher 时默认使用的 MinIO 客户端标签',
            hotReload: true
        },
        'minio.clients': {
            schema: z.array(minioClientItemSchema).default([]),
            typeLabel: 'MinioClientConfig[]',
            description: 'MinIO 客户端集群列表（含 host/port/凭证/matcher/defaultBucket/bucketMapping）',
            hotReload: true,
            sensitive: true
        },
        'qdrant.client.host': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Qdrant 向量数据库主机名',
            hotReload: true
        },
        'qdrant.client.port': {
            schema: z.number().int().min(1).max(65535).default(443),
            typeLabel: 'number',
            description: 'Qdrant 向量数据库端口',
            hotReload: true
        },
        'qdrant.client.apiKey': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Qdrant 访问 API Key',
            hotReload: true,
            sensitive: true
        },
        ssh: {
            schema: z.record(z.string(), z.object({
                host: z.string().min(1),
                port: z.number().int().min(1).max(65535).default(22),
                username: z.string().min(1),
                privateKey: z.string().optional(),
                password: z.string().optional(),
                passphrase: z.string().optional()
            })).default({}),
            typeLabel: 'Record<alias, SshNode>',
            description: '按主机别名索引的 SSH 连接节点配置（如 storage / fedora）',
            hotReload: true,
            dynamicChildren: true,
            dynamicChildShape: {
                host: {
                    schema: z.string().min(1),
                    typeLabel: 'string',
                    description: 'SSH 目标主机地址',
                    hotReload: true
                },
                port: {
                    schema: z.number().int().min(1).max(65535).default(22),
                    typeLabel: 'number',
                    description: 'SSH 端口',
                    hotReload: true
                },
                username: {
                    schema: z.string().min(1),
                    typeLabel: 'string',
                    description: 'SSH 登录用户名',
                    hotReload: true
                },
                privateKey: {
                    schema: z.string().optional(),
                    typeLabel: 'string',
                    description: 'SSH 私钥内容',
                    hotReload: true,
                    sensitive: true
                },
                password: {
                    schema: z.string().optional(),
                    typeLabel: 'string',
                    description: 'SSH 登录密码（可选）',
                    hotReload: true,
                    sensitive: true
                },
                passphrase: {
                    schema: z.string().optional(),
                    typeLabel: 'string',
                    description: 'SSH 私钥口令（可选）',
                    hotReload: true,
                    sensitive: true
                }
            }
        },
        'aria2.rpc.host': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Aria2 RPC 主机地址',
            hotReload: true
        },
        'aria2.rpc.port': {
            schema: z.number().int().min(1).max(65535).default(6800),
            typeLabel: 'number',
            description: 'Aria2 RPC 端口',
            hotReload: true
        },
        'aria2.rpc.secret': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Aria2 RPC 密钥 Token',
            hotReload: true,
            sensitive: true
        },
        'aria2.rpc.savePath': {
            schema: z.string().min(1).optional(),
            typeLabel: 'string',
            description: 'Aria2 下载落盘目录',
            hotReload: true
        },
        'aria2.rpc.timeout': {
            schema: z.number().int().positive().default(10000),
            typeLabel: 'number<ms>',
            description: 'Aria2 RPC 请求超时时间（毫秒）',
            hotReload: true
        },
        'qbit.rpc.host': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'qBittorrent WebUI 主机地址',
            hotReload: true
        },
        'qbit.rpc.port': {
            schema: z.number().int().min(1).max(65535),
            typeLabel: 'number',
            description: 'qBittorrent WebUI 端口',
            hotReload: true
        },
        'qbit.rpc.username': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'qBittorrent 登录用户名（可选）',
            hotReload: true
        },
        'qbit.rpc.password': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'qBittorrent 登录密码（可选）',
            hotReload: true,
            sensitive: true
        },
        'qbit.rpc.savePath': {
            schema: z.string().min(1).optional(),
            typeLabel: 'string',
            description: 'qBittorrent 默认保存路径',
            hotReload: true
        },
        'qbit.rpc.timeout': {
            schema: z.number().int().positive().default(10000),
            typeLabel: 'number<ms>',
            description: 'qBittorrent WebUI RPC 请求超时时间（毫秒）',
            hotReload: true
        }
    }
});
