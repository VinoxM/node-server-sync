import { z } from 'zod';
import { defineConfigSection, regexStringSchema } from '../defineConfigSection.js';

const rssMatcherSchema = z.object({
    name: z.string().min(1),
    source: z.url(),
    regex: regexStringSchema,
    keyword: z.boolean().default(true),
    match: z.string().min(1)
});

const biliveTagMappingSchema = z.object({
    hostName: z.string().min(1),
    tags: z.array(z.string().min(1)).default([])
});

const clashSubscriptionSourceSchema = z.object({
    url: z.url(),
    label: z.string().min(1),
    isDefault: z.boolean().optional()
});

const statisticsScanOptionSchema = z.object({
    dbName: z.string().min(1),
    tables: z.array(z.object({
        tableName: z.string().min(1),
        linkColumn: z.string().min(1),
        sizeColumn: z.string().min(1),
        matchers: z.array(z.string().min(1)).optional()
    }))
});

export default defineConfigSection({
    id: 'business',
    title: '业务领域配置（番剧 / 媒体 / 录播 / Clash / 爬虫 / 统计 / WOL）',
    description: '各业务模块运行参数、正则匹配规则、媒体进度、存储统计与局域网唤醒配置。',
    order: 70,
    fields: {
        // --- RSS & Bangumi ---
        'rss.convertMkvToMp4.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '下载 MKV 番剧后是否自动转封装为 MP4',
            hotReload: true
        },
        'rss.extractMkvSubtitle.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '下载 MKV 番剧后是否自动抽取内封字幕与字体',
            hotReload: true
        },
        'rss.semanticSearch.similarity': {
            schema: z.number().min(0).max(1).default(0.5),
            typeLabel: 'number(0-1)',
            description: 'RSS 向量语义检索相似度阈值',
            hotReload: true
        },
        'rss.subscribeHandler.parallelNum': {
            schema: z.number().int().positive().default(3),
            typeLabel: 'number',
            description: 'RSS 订阅同步并发处理数',
            hotReload: true
        },
        'rss.subscribeHandler.everyHandleCount': {
            schema: z.number().int().positive().default(30),
            typeLabel: 'number',
            description: '每批处理 RSS 条目上限',
            hotReload: true
        },
        'rss.subscribeHandler.handleDelay': {
            schema: z.number().int().min(0).default(5000),
            typeLabel: 'number<ms>',
            description: 'RSS 订阅批次处理间隔（毫秒）',
            hotReload: true
        },
        'rss.regex.historyLimit': {
            schema: z.number().int().positive().default(20),
            typeLabel: 'number',
            description: 'RSS 正则历史记录保留条数上限',
            hotReload: true
        },
        'rss.matchers': {
            schema: z.array(rssMatcherSchema).default([]),
            typeLabel: 'RssMatcher[]',
            description: '支持的 RSS 站点源与关键词搜索模板列表',
            hotReload: true
        },
        'rss.awaitRssUpdating': {
            schema: z.array(regexStringSchema).default([]),
            typeLabel: 'regex[]',
            description: '在 RSS 更新执行期间需要串行等待互斥的接口路径列表',
            hotReload: true,
            regexList: true
        },
        'rss.episodeMatches': {
            schema: z.array(regexStringSchema).default([]),
            typeLabel: 'regex[]',
            description: '从种子标题提取集数的正则表达式优先级列表',
            hotReload: true,
            regexList: true
        },
        'rss.animeExtRegex': {
            schema: regexStringSchema,
            typeLabel: 'regex',
            description: '番剧视频文件扩展名匹配正则',
            hotReload: true
        },
        'rss.subtitleExtRegex': {
            schema: regexStringSchema,
            typeLabel: 'regex',
            description: '字幕文件扩展名匹配正则',
            hotReload: true
        },
        'rss.subtitleMatchers': {
            schema: z.array(regexStringSchema).default([]),
            typeLabel: 'regex[]',
            description: '中文字幕轨道优选匹配正则列表',
            hotReload: true,
            regexList: true
        },
        'rss.torrentSync.enable': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '是否启用下载任务种子状态巡检同步',
            hotReload: true
        },
        'rss.torrentSync.staleResolvingMinutes': {
            schema: z.number().int().positive().default(30),
            typeLabel: 'number<min>',
            description: '种子解析超时判定阈值（分钟）',
            hotReload: true
        },
        'rss.episodeBackfill.batchSize': {
            schema: z.number().int().positive().default(20),
            typeLabel: 'number',
            description: 'AI 集数回填单批处理条数',
            hotReload: true
        },
        'rss.episodeBackfill.timeout': {
            schema: z.number().int().positive().default(30000),
            typeLabel: 'number<ms>',
            description: 'AI 集数回填单次推理超时时间（毫秒）',
            hotReload: true
        },
        'rss.episodeBackfill.allowRange': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: 'AI 集数识别是否允许合集范围表达（如 01-12）',
            hotReload: true
        },
        'rss.episodeBackfill.autoRetryFailed': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否自动重试历史失败的集数识别记录',
            hotReload: true
        },
        'rss.episodeBackfill.autoIgnoreExtra': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否自动忽略 SP / PV 等非正片条目',
            hotReload: true
        },
        'rss.episodeBackfill.syncFallbackEnable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '实时同步链路未命中正则时是否同步调用 AI 兜底',
            hotReload: true
        },
        'bangumi.token': {
            schema: z.string().min(1).optional(),
            typeLabel: 'string',
            description: 'Bangumi API 访问 Access Token',
            hotReload: true,
            sensitive: true
        },

        // --- Media & Bilive ---
        'media.progress.prefix': {
            schema: z.string().min(1).default('media'),
            typeLabel: 'string',
            description: '播放进度 Redis Key 命名空间前缀',
            hotReload: false
        },
        'media.progress.ttlSeconds': {
            schema: z.number().int().positive().default(90 * 24 * 60 * 60),
            typeLabel: 'expression<sec>',
            description: '云端播放进度 TTL（秒，支持 mathjs 表达式，默认 90 天）',
            hotReload: true,
            evaluator: true
        },
        'media.progress.maxHistoryLimit': {
            schema: z.number().int().positive().default(200),
            typeLabel: 'number',
            description: '单用户保留的最大播放历史条数',
            hotReload: true
        },
        'media.progress.finishedThreshold': {
            schema: z.number().min(0.5).max(1).default(0.95),
            typeLabel: 'number(0.5-1)',
            description: '判定视频已看完的播放进度比例阈值',
            hotReload: true
        },
        'media.aria2Upload.concurrency': {
            schema: z.number().int().positive().default(3),
            typeLabel: 'number',
            description: 'Aria2 完成文件转存 MinIO 的最大并发数',
            hotReload: true
        },
        'media.aria2Sync.enable': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '是否启用 Aria2 下载任务状态定时巡检',
            hotReload: true
        },
        'media.aria2Sync.staleUploadingMinutes': {
            schema: z.number().int().positive().default(60),
            typeLabel: 'number<min>',
            description: '上传中状态卡死超时回收阈值（分钟）',
            hotReload: true
        },
        'media.aria2Sync.stalePreparedMinutes': {
            schema: z.number().int().positive().default(10),
            typeLabel: 'number<min>',
            description: '准备中状态（无在途下载任务）卡死超时回收阈值（分钟）',
            hotReload: true
        },
        'bilive.host': {
            schema: z.string().min(1).default('fedora'),
            typeLabel: 'string',
            description: 'Bilive 录播机服务主机地址',
            hotReload: true
        },
        'bilive.port': {
            schema: z.number().int().min(1).max(65535).default(20356),
            typeLabel: 'number',
            description: 'Bilive 录播机端口',
            hotReload: true
        },
        'bilive.auth.username': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Bilive 接口 Basic Auth 用户名',
            hotReload: true
        },
        'bilive.auth.password': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Bilive 接口 Basic Auth 密码',
            hotReload: true,
            sensitive: true
        },
        'bilive.uploadCategory': {
            schema: z.string().min(1).default('record'),
            typeLabel: 'string',
            description: '录播归档上传至媒体库使用的默认分类名',
            hotReload: true
        },
        'bilive.record.savePath': {
            schema: z.string().min(1).default('/mnt/storage-0/bilive/recording'),
            typeLabel: 'string',
            description: '录播机切片存储根目录',
            hotReload: true
        },
        'bilive.tagMapping': {
            schema: z.array(biliveTagMappingSchema).default([]),
            typeLabel: 'BiliveTagMapping[]',
            description: '按主播名自动附加媒体库标签的映射列表',
            hotReload: true
        },

        // --- Clash ---
        'clash.path.deployment': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Clash/Mihomo 线上发布配置目录',
            hotReload: true
        },
        'clash.path.persistence': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Clash 配置持久化根目录',
            hotReload: true
        },
        'clash.path.subscription': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Clash 原始订阅落盘目录',
            hotReload: true
        },
        'clash.path.concat': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Clash 合并产物目录',
            hotReload: true
        },
        'clash.path.backup': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Clash 配置发布前备份目录',
            hotReload: true
        },
        'clash.path.tailscale': {
            schema: z.string().min(1),
            typeLabel: 'string',
            description: 'Clash Tailscale 规则目录',
            hotReload: true
        },
        'clash.deployment.mixin': {
            schema: z.record(z.string(), z.any()).default({}),
            typeLabel: 'Record<string, any>',
            description: '合并进 Clash 最终配置的 Mixin 覆盖段（含 controller/secret/rules 等）',
            hotReload: true,
            dynamicChildren: true
        },
        'clash.subscription.sources': {
            schema: z.array(clashSubscriptionSourceSchema).default([]),
            typeLabel: 'ClashSource[]',
            description: '上游代理订阅源列表（含敏感订阅 URL）',
            hotReload: true,
            sensitive: true
        },
        'clash.concat.proxyFilters': {
            schema: z.array(z.string()).default([]),
            typeLabel: 'string[]',
            description: '节点名称排除关键词列表',
            hotReload: true
        },
        'clash.concat.proxyGroupFilters': {
            schema: z.array(z.string()).default([]),
            typeLabel: 'string[]',
            description: '代理分组排除名称列表',
            hotReload: true
        },
        'clash.concat.excludeKeys': {
            schema: z.array(z.string()).default([]),
            typeLabel: 'string[]',
            description: '合并订阅时剔除的上游顶层配置键',
            hotReload: true
        },
        'clash.concat.fallbackUrl': {
            schema: z.url().default('http://www.gstatic.com/generate_204'),
            typeLabel: 'url',
            description: '代理测速与健康检查默认 URL',
            hotReload: true
        },
        'clash.concat.groupMapping': {
            schema: z.record(z.string(), z.array(z.string())).default({}),
            typeLabel: 'Record<group, string[]>',
            description: '按关键词将节点归类至地区分组的映射表',
            hotReload: true,
            dynamicChildren: true
        },
        'clash.backup.fileLimit': {
            schema: z.number().int().positive().default(10),
            typeLabel: 'number',
            description: 'Clash 历史备份文件最大保留份数',
            hotReload: true
        },

        // --- Tailscale ---
        'tailscale.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否启用 Tailscale Auth-Key 动态托管与只读机器巡检',
            hotReload: true
        },
        'tailscale.apiBaseUrl': {
            schema: z.url().default('https://api.tailscale.com'),
            typeLabel: 'url',
            description: 'Tailscale REST API v2 基础地址',
            hotReload: true
        },
        'tailscale.tailnet': {
            schema: z.string().min(1).default('-'),
            typeLabel: 'string',
            description: '目标 Tailnet 标识（默认 "-" 表示当前 OAuth Client 所属主 Tailnet）',
            hotReload: true
        },
        'tailscale.managedTag': {
            schema: z.string().regex(/^tag:[a-zA-Z0-9._-]+$/).default('tag:mihomo-client'),
            typeLabel: 'string',
            description: '唯一受管的 Tailscale ACL Tag（仅查询与操作该 Tag 下的 Auth-Key 与机器）',
            hotReload: true
        },
        'tailscale.keyDescriptionPrefix': {
            schema: z.string().regex(/^[a-zA-Z0-9 -]{1,24}$/).default('ns-mihomo-'),
            typeLabel: 'string',
            description: '托管 Auth-Key 的描述前缀（仅允许字母、数字、空格与连字符，用于识别本服务签发的密钥）',
            hotReload: true
        },
        'tailscale.useProxy': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '访问 Tailscale API 时是否复用全局 axios.proxy 代理',
            hotReload: true
        },
        'tailscale.timeoutMs': {
            schema: z.number().int().min(1000).max(60000).default(10000),
            typeLabel: 'number<ms>',
            description: 'Tailscale API 单次请求超时时间（毫秒）',
            hotReload: true
        },
        'tailscale.oauth.clientId': {
            schema: z.string().default(''),
            typeLabel: 'string',
            description: 'Tailscale OAuth Client ID（仅通过私有配置或 K3S ConfigMap 注入）',
            hotReload: true,
            sensitive: true
        },
        'tailscale.oauth.clientSecret': {
            schema: z.string().default(''),
            typeLabel: 'string',
            description: 'Tailscale OAuth Client Secret（仅通过私有配置或 K3S ConfigMap 注入）',
            hotReload: true,
            sensitive: true
        },
        'tailscale.keyDefaults.reusable': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '新签发 Auth-Key 默认是否可复用（经常重连场景默认开启）',
            hotReload: true
        },
        'tailscale.keyDefaults.ephemeral': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '新签发 Auth-Key 默认是否为临时节点（离线自动清理）',
            hotReload: true
        },
        'tailscale.keyDefaults.preauthorized': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '新签发 Auth-Key 默认是否免审批自动授权入网',
            hotReload: true
        },
        'tailscale.keyDefaults.expirySeconds': {
            schema: z.number().int().min(3600).max(7776000).default(7776000),
            typeLabel: 'number<s>',
            description: '新签发 Auth-Key 默认有效期秒数（3600 ~ 7776000，默认 90 天）',
            hotReload: true
        },
        'tailscale.rotation.renewBeforeDays': {
            schema: z.number().int().min(1).max(60).default(7),
            typeLabel: 'number<days>',
            description: 'Auth-Key 距离过期不足指定天数时自动触发轮换',
            hotReload: true
        },
        'tailscale.rotation.oldKeyGraceHours': {
            schema: z.number().int().min(0).max(168).default(24),
            typeLabel: 'number<hours>',
            description: '轮换新 Key 后旧 Key 保留宽限期小时数（到期后再自动吊销）',
            hotReload: true
        },
        'tailscale.machineScan.staleOfflineDays': {
            schema: z.number().int().min(1).max(365).default(14),
            typeLabel: 'number<days>',
            description: '受管标签机器连续离线达到该天数后标记为疑似僵尸机（亦作为定时自动清理离线阈值）',
            hotReload: true
        },
        'tailscale.machineCleanup.enable': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否开启定时自动清理受管标签离线僵尸机器（false 时定时任务仅只读巡检，不影响管理员手动删除）',
            hotReload: true
        },
        'tailscale.machineCleanup.dryRun': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '定时清理演练开关（true 时仅筛选并写入审计记录，不调用 Tailscale DELETE 接口）',
            hotReload: true
        },
        'tailscale.machineCleanup.maxDeletePerRun': {
            schema: z.number().int().min(1).max(50).default(5),
            typeLabel: 'number',
            description: '单次定时清理允许删除的最大机器数熔断上限（超出则整批中止不删并告警）',
            hotReload: true
        },
        'tailscale.machineCleanup.protectedHostnames': {
            schema: z.array(z.string().min(1)).default([]),
            typeLabel: 'string[]',
            description: '静态受保护主机名白名单（大小写不敏感，跳过定时自动清理）',
            hotReload: true
        },

        // --- Crawl ---
        'crawl.browser.headless': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: 'Puppeteer 爬虫浏览器是否无头运行',
            hotReload: true
        },
        'crawl.browser.executablePath': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: 'Chromium 可执行文件路径（缺省自动读取环境变量或按运行环境探测）',
            hotReload: true
        },
        'crawl.browser.idleTimeout': {
            schema: z.number().int().positive().default(300000),
            typeLabel: 'number<ms>',
            description: '爬虫浏览器空闲自动回收超时（毫秒）',
            hotReload: true
        },
        'crawl.browser.proxy': {
            schema: z.string().optional(),
            typeLabel: 'string',
            description: '爬虫浏览器代理地址',
            hotReload: true
        },
        'crawl.browser.args': {
            schema: z.array(z.string()).default([]),
            typeLabel: 'string[]',
            description: 'Chromium 额外启动参数',
            hotReload: true
        },
        'crawl.browser.blockResources': {
            schema: z.array(z.string().min(1)).default(['image', 'font', 'media']),
            typeLabel: 'string[]',
            description: '要拦截阻断的资源类型列表（仅建议 image/font/media，script/document/xhr 等会被强制忽略）',
            hotReload: true
        },
        'crawl.hanime1.skipInside': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '抓取时是否跳过里区内容',
            hotReload: true
        },
        'crawl.hanime1.skipDance': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '抓取时是否跳过 Dance 分区',
            hotReload: true
        },
        'crawl.hanime1.ignoreAuthorExists': {
            schema: z.boolean().default(false),
            typeLabel: 'boolean',
            description: '是否忽略作者存在性判断：false=仅抓取作者已存在的视频；true=不限作者是否已存在',
            hotReload: true
        },
        'crawl.hanime1.concurrency': {
            schema: z.number().int().min(1).max(5).default(2),
            typeLabel: 'number',
            description: '爬取并发度（建议 1~3，过高易触发 Cloudflare 限流）',
            hotReload: true
        },
        'crawl.hanime1.saveBatchSize': {
            schema: z.number().int().min(1).default(5),
            typeLabel: 'number',
            description: '增量入库批次大小（抓到指定数量即先入库，不再等全部抓完）',
            hotReload: true
        },
        'crawl.hanime1.maxDurationMs': {
            schema: z.number().int().min(0).default(0),
            typeLabel: 'number<ms>',
            description: '单次抓取最长运行时长（毫秒，0 表示不限制；超时后自动中止并保留已抓数据）',
            hotReload: true
        },
        'crawl.hanime1.flushPath': {
            schema: z.array(z.string().min(1)).default([]),
            typeLabel: 'string[]',
            description: '定时增量抓取的目标页面路径列表',
            hotReload: true
        },

        // --- Statistics ---
        'statistics.scanOptions': {
            schema: z.array(statisticsScanOptionSchema).default([]),
            typeLabel: 'StorageScanOption[]',
            description: 'MinIO 存储统计扫描的数据库与表/列配置清单',
            hotReload: true
        },
        'statistics.bucketUsage.statQueryBatch': {
            schema: z.number().int().positive().default(10),
            typeLabel: 'number',
            description: '并发查询 MinIO 对象 Stat 的批次大小',
            hotReload: true
        },
        'statistics.bucketUsage.backfillBatch': {
            schema: z.number().int().positive().default(100),
            typeLabel: 'number',
            description: '回填 object_size 的写库批次大小',
            hotReload: true
        },
        'statistics.bucketUsage.scanBatchSize': {
            schema: z.number().int().positive().default(2000),
            typeLabel: 'number',
            description: '分页扫描统计记录单批条数',
            hotReload: true
        },
        'statistics.houseKeep.enable': {
            schema: z.boolean().default(true),
            typeLabel: 'boolean',
            description: '是否启用存储统计历史快照过期清理',
            hotReload: true
        },
        'statistics.houseKeep.expire': {
            schema: z.number().int().positive().default(30 * 24 * 60 * 60 * 1000),
            typeLabel: 'expression<ms>',
            description: '存储统计快照保留时长（毫秒，默认 30 天）',
            hotReload: true,
            evaluator: true
        },

        // --- Wake-on-LAN ---
        'wakeOnLan.broadcast': {
            schema: z.string().nullable().optional(),
            typeLabel: 'string | null',
            description: '局域网 WOL 广播地址（可选）',
            hotReload: true
        },
        'wakeOnLan.hosts': {
            schema: z.array(z.any()).default([]),
            typeLabel: 'WolHost[]',
            description: '支持局域网唤醒/远程控制的主机列表（可选）',
            hotReload: true
        }
    }
});
