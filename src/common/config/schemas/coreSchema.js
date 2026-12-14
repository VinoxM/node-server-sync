import { z } from 'zod';
import { defineConfigSection } from '../defineConfigSection.js';

const sqliteTableSchema = z.object({
    tableName: z.string().min(1),
    DDL: z.string().min(1)
});

const logLevelSchema = z.enum(['off', 'error', 'warn', 'info', 'debug']);
const safeLogFileNameSchema = z.string().min(1).refine(
    (v) => !v.includes('/') && !v.includes('\\') && !v.includes('..') && v !== '.',
    'fileName must be a single filename without path separators'
);

export default defineConfigSection({
    id: 'core',
    title: '基础运行、日志与数据库',
    description: '服务端口、Profile 激活、日志落盘、SQLite 多库、Redis 缓存与出站 HTTP 代理。',
    order: 10,
    fields: {
        'profiles.active': {
            schema: z.string().min(1).default('main,sqlite'),
            typeLabel: 'string',
            description: '默认激活的配置 Profile 列表（逗号分隔，可被启动参数 --active 叠加）',
            hotReload: false
        },
        'logger.level': {
            schema: logLevelSchema.default('info'),
            typeLabel: 'enum',
            description: '全局默认日志输出级别（off / error / warn / info / debug），同时作为 consoleLevel 与 fileLevel 的兜底值',
            hotReload: true
        },
        'logger.consoleLevel': {
            schema: logLevelSchema.optional(),
            typeLabel: 'enum',
            description: '全局默认控制台输出级别（off / error / warn / info / debug，缺省继承 logger.level）',
            hotReload: true
        },
        'logger.fileLevel': {
            schema: logLevelSchema.optional(),
            typeLabel: 'enum',
            description: '全局默认文件落盘级别（off / error / warn / info / debug，缺省继承 logger.level）',
            hotReload: true
        },
        'logger.savePath': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: '日志文件持久化目录路径（支持 @/ 相对项目根目录）',
            hotReload: false
        },
        'logger.maxFileSize': {
            schema: z.number().int().positive().default(1 * 1024 * 1024),
            typeLabel: 'number | mathExpr (bytes)',
            description: '单通道日志文件轮转体积上限（字节，支持 mathjs 表达式，默认 1MB）',
            evaluator: true,
            hotReload: false
        },
        'logger.maxFiles': {
            schema: z.number().int().min(1).max(100).default(5),
            typeLabel: 'number',
            description: '单通道最大历史轮转日志文件保留份数（默认 5）',
            hotReload: false
        },
        'logger.channels': {
            schema: z.record(z.string(), z.object({
                fileName: safeLogFileNameSchema.optional(),
                level: logLevelSchema.optional(),
                consoleLevel: logLevelSchema.optional(),
                fileLevel: logLevelSchema.optional(),
                maxFileSize: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
                maxFiles: z.number().int().min(1).max(100).optional(),
                mirrorError: z.boolean().optional()
            })).default({}),
            typeLabel: 'Record<channel, { fileName?, level?, consoleLevel?, fileLevel?, maxFileSize?, maxFiles?, mirrorError? }>',
            description: '按日志通道覆写落盘文件名、轮转配额、控制台/文件独立级别与 ERROR 主通道镜像策略（如 schedule）',
            hotReload: true,
            dynamicChildren: true,
            dynamicChildShape: {
                fileName: {
                    schema: safeLogFileNameSchema.optional(),
                    typeLabel: 'string',
                    description: '通道日志文件名（单文件名，默认 default=logger.log、其余=<channel>.log）',
                    hotReload: false
                },
                level: {
                    schema: logLevelSchema.optional(),
                    typeLabel: 'enum',
                    description: '该通道默认日志级别（off / error / warn / info / debug）',
                    hotReload: true
                },
                consoleLevel: {
                    schema: logLevelSchema.optional(),
                    typeLabel: 'enum',
                    description: '该通道控制台输出级别（默认继承 channels.<ch>.level -> logger.consoleLevel -> logger.level）',
                    hotReload: true
                },
                fileLevel: {
                    schema: logLevelSchema.optional(),
                    typeLabel: 'enum',
                    description: '该通道文件落盘级别（默认继承 channels.<ch>.level -> logger.fileLevel -> logger.level）',
                    hotReload: true
                },
                maxFileSize: {
                    schema: z.number().int().positive().optional(),
                    typeLabel: 'number | mathExpr (bytes)',
                    description: '该通道单文件轮转上限（字节，支持 mathjs 表达式，默认继承 logger.maxFileSize）',
                    evaluator: true,
                    hotReload: false
                },
                maxFiles: {
                    schema: z.number().int().min(1).max(100).optional(),
                    typeLabel: 'number',
                    description: '该通道最大历史轮转文件份数（默认继承 logger.maxFiles）',
                    hotReload: false
                },
                mirrorError: {
                    schema: z.boolean().optional(),
                    typeLabel: 'boolean',
                    description: '非 default 通道的 ERROR 日志是否镜像一份写入主通道 logger.log（默认 true）',
                    hotReload: true
                }
            }
        },
        'server.port': {
            schema: z.number().int().min(1).max(65535).default(8800),
            typeLabel: 'number',
            description: 'HTTP / WebSocket 服务监听端口',
            hotReload: false
        },
        'server.cors': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '是否启用 Express CORS 跨域响应头',
            hotReload: false
        },
        'sqlite.defaultDB': {
            schema: z.string().min(1).default('anime'),
            typeLabel: 'string',
            description: '未指定 dbName 时默认使用的 SQLite 逻辑库名称',
            hotReload: false
        },
        'sqlite.dbPath': {
            schema: z.string().min(1).default('@/db'),
            typeLabel: 'string',
            description: 'SQLite 数据库文件存放目录',
            hotReload: false
        },
        'sqlite.executionPath': {
            schema: z.string().min(1).default('@/resource/execution'),
            typeLabel: 'string',
            description: '版本化迁移脚本（.sql / .js）扫描目录',
            hotReload: false
        },
        'sqlite.db': {
            schema: z.record(z.string(), z.array(sqliteTableSchema)).default({}),
            typeLabel: 'Record<dbName, TableDDL[]>',
            description: '按业务领域分库的 SQLite 表结构 DDL 定义集合',
            hotReload: false,
            dynamicChildren: true
        },
        'redis.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否启用 Redis（关闭时鉴权与进度存储自动降级本地内存）',
            hotReload: false
        },
        'redis.host': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Redis 服务主机地址',
            hotReload: false
        },
        'redis.port': {
            schema: z.number().int().min(1).max(65535).default(6379),
            typeLabel: 'number',
            description: 'Redis 服务端口',
            hotReload: false
        },
        'redis.database': {
            schema: z.number().int().min(0).max(15).default(0),
            typeLabel: 'number',
            description: 'Redis 逻辑库编号 (0-15)',
            hotReload: false
        },
        'redis.username': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Redis ACL 认证用户名',
            hotReload: false
        },
        'redis.password': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Redis 认证密码',
            hotReload: false,
            sensitive: true
        },
        'redis.failureThreshold': {
            schema: z.number().int().min(1).default(5),
            typeLabel: 'number',
            description: 'Redis 熔断连续失败阈值',
            hotReload: false
        },
        'redis.recoveryTimeout': {
            schema: z.number().int().min(1).default(30),
            typeLabel: 'number',
            description: 'Redis 熔断恢复探测间隔（秒）',
            hotReload: false
        },
        'axios.proxy.protocol': {
            schema: z.enum(['http', 'https']).default('http'),
            typeLabel: 'enum',
            description: '外部抓取/代理请求的出站代理协议',
            hotReload: true
        },
        'axios.proxy.host': {
            schema: z.string().min(1).default('127.0.0.1'),
            typeLabel: 'string',
            description: '出站代理主机地址',
            hotReload: true
        },
        'axios.proxy.port': {
            schema: z.number().int().min(1).max(65535).default(7890),
            typeLabel: 'number',
            description: '出站代理端口',
            hotReload: true
        }
    }
});
