import { z } from 'zod';
import { defineConfigSection } from '../defineConfigSection.js';

const allowedClientSchema = z.object({
    id: z.string().min(1),
    secret: z.string().min(1),
    maxTokenStore: z.number().int().positive().optional()
});

export default defineConfigSection({
    id: 'auth',
    title: '账号鉴权、加解密与头像',
    description: 'JWT 签发、RBAC 初始管理员、客户端白名单、设备绑定模式、AES/TOTP 密钥及用户头像限制。',
    order: 30,
    fields: {
        'auth.adminUsers': {
            schema: z.union([z.array(z.string().min(1)), z.string()]).default([]),
            typeLabel: 'string[]',
            description: '首次冷启动无管理员时自动授予 admin 角色的初始用户名列表',
            hotReload: false
        },
        'auth.deviceBinding.mode': {
            schema: z.enum(['compat', 'strict']).default('compat'),
            typeLabel: 'enum',
            description: '登录设备绑定模式（compat=兼容不带 device-id；strict=强制要求 device-id）',
            hotReload: true
        },
        'auth.secretKey': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'JWT 会话签名密钥',
            hotReload: true,
            sensitive: true
        },
        'auth.maxTokenStore': {
            schema: z.number().int().positive().default(3),
            typeLabel: 'number',
            description: '单客户端默认最大并存活跃会话 Token 数',
            hotReload: true
        },
        'auth.defaultTokenExpire': {
            schema: z.union([z.string().min(1), z.number().positive()]).default('30d'),
            typeLabel: 'string | number',
            description: 'JWT 默认有效期（如 30d / 7d / 秒数）',
            hotReload: true
        },
        'auth.allowedClients': {
            schema: z.array(allowedClientSchema).default([]),
            typeLabel: 'AllowedClient[]',
            description: '允许接入登录的合法客户端列表（含 id、secret、maxTokenStore）',
            hotReload: true,
            sensitive: true
        },
        'crypto.aes.key': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: '前后端密码与 Token 传输层 AES-128-CBC 密钥',
            hotReload: false,
            sensitive: true
        },
        'crypto.aes.iv': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: '前后端密码与 Token 传输层 AES-128-CBC 初始向量 IV',
            hotReload: false,
            sensitive: true
        },
        'totp.timeStep': {
            schema: z.number().int().positive().default(30),
            typeLabel: 'number',
            description: 'TOTP 动态验证码时间步长（秒）',
            hotReload: false
        },
        'totp.digits': {
            schema: z.number().int().min(4).max(10).default(6),
            typeLabel: 'number',
            description: 'TOTP 验证码位数',
            hotReload: false
        },
        'totp.algorithm': {
            schema: z.enum(['sha1', 'sha256', 'sha512']).default('sha256'),
            typeLabel: 'enum',
            description: 'TOTP HMAC 哈希算法',
            hotReload: false
        },
        'totp.secret': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'TOTP 共享密钥',
            hotReload: false,
            sensitive: true
        },
        'totp.tolerance': {
            schema: z.number().int().min(0).max(10).default(2),
            typeLabel: 'number',
            description: 'TOTP 允许的前后时间步容差窗口',
            hotReload: false
        },
        'account.avatar.bucket': {
            schema: z.string().min(1).default('avatar'),
            typeLabel: 'string',
            description: '用户头像落盘使用的 MinIO Bucket 名称',
            hotReload: true
        },
        'account.avatar.maxBytes': {
            schema: z.number().int().positive().max(2 * 1024 * 1024).default(262144),
            typeLabel: 'number<bytes>',
            description: '单张头像二进制体积硬上限（字节，默认 256KB）',
            hotReload: true
        },
        'account.avatar.minDimension': {
            schema: z.number().int().min(8).default(16),
            typeLabel: 'number<px>',
            description: '头像最小合法像素宽高',
            hotReload: true
        },
        'account.avatar.maxDimension': {
            schema: z.number().int().max(2048).default(512),
            typeLabel: 'number<px>',
            description: '头像最大合法像素宽高',
            hotReload: true
        }
    }
});
