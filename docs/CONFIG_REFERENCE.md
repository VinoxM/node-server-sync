# `node-server` 配置项参考手册

> 本文件由 [`scripts/generateConfigDocs.js`](../scripts/generateConfigDocs.js) 基于 `src/common/config/schemas/` 自动生成，**请勿手动编辑**。  
> 新增或修改配置项后，请更新对应域 Schema 并执行 `npm run gen:config-doc` 重新生成。

## 配置加载优先级（由低到高覆盖）

1. `resource/application.yaml`（基础默认配置）
2. `resource/application-main.yaml` / `resource/application-sqlite.yaml`（通用与表结构 Profile）
3. `resource/application-dev.yaml`（本地开发 Profile，由 `--active=main,sqlite,dev` 激活）
4. K3s ConfigMap `node-server-extra-config`（`k3s-deployments/node-server/extra-config.yaml`，线上实时热覆盖）

## 热更新说明

- **热更新 = 是**：修改 K3s ConfigMap 后通过 `k3sWatchWorker` 自动重新加载并生效，无需重启 Pod。
- **热更新 = 否**：仅在进程启动期初始化读取，修改后需滚动重启 `node-server` Pod 生效。

## 基础运行、日志与数据库 (`core`)

服务端口、Profile 激活、日志落盘、SQLite 多库、Redis 缓存与出站 HTTP 代理。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `profiles.active` | `string` | `"main,sqlite"` | 否 | 否 | 默认激活的配置 Profile 列表（逗号分隔，可被启动参数 --active 叠加） |
| `logger.level` | `enum` | `"info"` | 是 | 否 | 全局默认日志输出级别（off / error / warn / info / debug），同时作为 consoleLevel 与 fileLevel 的兜底值 |
| `logger.consoleLevel` | `enum` | — | 是 | 否 | 全局默认控制台输出级别（off / error / warn / info / debug，缺省继承 logger.level） |
| `logger.fileLevel` | `enum` | — | 是 | 否 | 全局默认文件落盘级别（off / error / warn / info / debug，缺省继承 logger.level） |
| `logger.savePath` | `string` | — | 否 | 否 | 日志文件持久化目录路径（支持 @/ 相对项目根目录） |
| `logger.maxFileSize` | `number \| mathExpr (bytes)` | `1048576` | 否 | 否 | 单通道日志文件轮转体积上限（字节，支持 mathjs 表达式，默认 1MB） |
| `logger.maxFiles` | `number` | `5` | 否 | 否 | 单通道最大历史轮转日志文件保留份数（默认 5） |
| `logger.channels` | `Record<channel, { fileName?, level?, consoleLevel?, fileLevel?, maxFileSize?, maxFiles?, mirrorError? }>` | `{}` | 是 | 否 | 按日志通道覆写落盘文件名、轮转配额、控制台/文件独立级别与 ERROR 主通道镜像策略（如 schedule） |
| `logger.channels.<name>.fileName` | `string` | — | 否 | 否 | 通道日志文件名（单文件名，默认 default=logger.log、其余=<channel>.log） |
| `logger.channels.<name>.level` | `enum` | — | 是 | 否 | 该通道默认日志级别（off / error / warn / info / debug） |
| `logger.channels.<name>.consoleLevel` | `enum` | — | 是 | 否 | 该通道控制台输出级别（默认继承 channels.<ch>.level -> logger.consoleLevel -> logger.level） |
| `logger.channels.<name>.fileLevel` | `enum` | — | 是 | 否 | 该通道文件落盘级别（默认继承 channels.<ch>.level -> logger.fileLevel -> logger.level） |
| `logger.channels.<name>.maxFileSize` | `number \| mathExpr (bytes)` | — | 否 | 否 | 该通道单文件轮转上限（字节，支持 mathjs 表达式，默认继承 logger.maxFileSize） |
| `logger.channels.<name>.maxFiles` | `number` | — | 否 | 否 | 该通道最大历史轮转文件份数（默认继承 logger.maxFiles） |
| `logger.channels.<name>.mirrorError` | `boolean` | — | 是 | 否 | 非 default 通道的 ERROR 日志是否镜像一份写入主通道 logger.log（默认 true） |
| `server.port` | `number` | `8800` | 否 | 否 | HTTP / WebSocket 服务监听端口 |
| `server.cors` | `boolean` | `true` | 否 | 否 | 是否启用 Express CORS 跨域响应头 |
| `sqlite.defaultDB` | `string` | `"anime"` | 否 | 否 | 未指定 dbName 时默认使用的 SQLite 逻辑库名称 |
| `sqlite.dbPath` | `string` | `"@/db"` | 否 | 否 | SQLite 数据库文件存放目录 |
| `sqlite.executionPath` | `string` | `"@/resource/execution"` | 否 | 否 | 版本化迁移脚本（.sql / .js）扫描目录 |
| `sqlite.db` | `Record<dbName, TableDDL[]>` | `{}` | 否 | 否 | 按业务领域分库的 SQLite 表结构 DDL 定义集合 |
| `redis.enable` | `boolean` | `false` | 否 | 否 | 是否启用 Redis（关闭时鉴权与进度存储自动降级本地内存） |
| `redis.host` | `string` | — | 否 | 否 | Redis 服务主机地址 |
| `redis.port` | `number` | `6379` | 否 | 否 | Redis 服务端口 |
| `redis.database` | `number` | `0` | 否 | 否 | Redis 逻辑库编号 (0-15) |
| `redis.username` | `string` | — | 否 | 否 | Redis ACL 认证用户名 |
| `redis.password` | `string` | — | 否 | 是 | Redis 认证密码 |
| `redis.failureThreshold` | `number` | `5` | 否 | 否 | Redis 熔断连续失败阈值 |
| `redis.recoveryTimeout` | `number` | `30` | 否 | 否 | Redis 熔断恢复探测间隔（秒） |
| `axios.proxy.protocol` | `enum` | `"http"` | 是 | 否 | 外部抓取/代理请求的出站代理协议 |
| `axios.proxy.host` | `string` | `"127.0.0.1"` | 是 | 否 | 出站代理主机地址 |
| `axios.proxy.port` | `number` | `7890` | 是 | 否 | 出站代理端口 |

## API 网关、限流与安全准入 (`api`)

请求体上限、通信签名默认密钥、接口动态禁用、令牌桶限流与恶意 IP 封禁。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `api.requestBodyLimit` | `expression<bytes>` | `2097152` | 是 | 否 | 全局 POST/PUT 请求体最大字节数（支持 mathjs 表达式，默认 2MB） |
| `api.defaultSecret` | `string` | — | 是 | 是 | 未显式声明 needSecret 路由使用的默认通信签名密钥 |
| `api.apiDisabled` | `regex[]` | `[]` | 是 | 否 | 全局禁用的 API 路径正则表达式列表 |
| `api.allowHosts` | `string[]` | `[]` | 是 | 否 | 全局允许访问来源 CIDR / 主机白名单（可选） |
| `api.authAuditMode` | `'off' \| 'warn' \| 'strict'` | `"strict"` | 否 | 否 | 路由启动期 Default Deny 鉴权审计模式（默认 strict 缺漏 needAuth 直接阻断启动，warn 仅打印告警） |
| `api.tokenBucket.config.enable` | `boolean` | `false` | 否 | 否 | 是否启用令牌桶限流器 |
| `api.tokenBucket.config.initSize` | `number` | `10` | 否 | 否 | 令牌桶初始令牌数 |
| `api.tokenBucket.config.maxSize` | `number` | `100` | 否 | 否 | 令牌桶最大容量 |
| `api.tokenBucket.config.rate` | `number` | `0.5` | 否 | 否 | 令牌补充速率（个/秒） |
| `api.tokenBucket.needToken` | `regex[]` | `[]` | 是 | 否 | 受令牌桶限流保护的接口路径匹配规则列表 |
| `api.ipBlocker.enable` | `boolean` | `false` | 否 | 否 | 是否启用高频异常请求自动 IP 封禁 |
| `api.ipBlocker.maxInterval` | `expression<ms>` | `60000` | 否 | 否 | IP 请求频次滑动统计窗口（毫秒，默认 60s） |
| `api.ipBlocker.maxCount` | `number` | `100` | 否 | 否 | 单个统计窗口内允许的最大请求次数 |
| `api.ipBlocker.blockTime` | `expression<ms>` | `86400000` | 否 | 否 | 触发封禁后的持续封锁时长（毫秒，默认 24h） |
| `api.ipBlocker.blockIgnore` | `regex[]` | `[]` | 是 | 否 | 免除 IP 封禁计数的白名单路径正则列表（如 /auth/avatar/*、/media/*） |

## 账号鉴权、加解密与头像 (`auth`)

JWT 签发、RBAC 初始管理员、客户端白名单、设备绑定模式、AES/TOTP 密钥及用户头像限制。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `auth.adminUsers` | `string[]` | `[]` | 否 | 否 | 首次冷启动无管理员时自动授予 admin 角色的初始用户名列表 |
| `auth.deviceBinding.mode` | `enum` | `"compat"` | 是 | 否 | 登录设备绑定模式（compat=兼容不带 device-id；strict=强制要求 device-id） |
| `auth.secretKey` | `string` | — | 是 | 是 | JWT 会话签名密钥 |
| `auth.maxTokenStore` | `number` | `3` | 是 | 否 | 单客户端默认最大并存活跃会话 Token 数 |
| `auth.defaultTokenExpire` | `string \| number` | `"30d"` | 是 | 否 | JWT 默认有效期（如 30d / 7d / 秒数） |
| `auth.allowedClients` | `AllowedClient[]` | `***` | 是 | 是 | 允许接入登录的合法客户端列表（含 id、secret、maxTokenStore） |
| `crypto.aes.key` | `string` | — | 否 | 是 | 前后端密码与 Token 传输层 AES-128-CBC 密钥 |
| `crypto.aes.iv` | `string` | — | 否 | 是 | 前后端密码与 Token 传输层 AES-128-CBC 初始向量 IV |
| `totp.timeStep` | `number` | `30` | 否 | 否 | TOTP 动态验证码时间步长（秒） |
| `totp.digits` | `number` | `6` | 否 | 否 | TOTP 验证码位数 |
| `totp.algorithm` | `enum` | `"sha256"` | 否 | 否 | TOTP HMAC 哈希算法 |
| `totp.secret` | `string` | — | 否 | 是 | TOTP 共享密钥 |
| `totp.tolerance` | `number` | `2` | 否 | 否 | TOTP 允许的前后时间步容差窗口 |
| `account.avatar.bucket` | `string` | `"avatar"` | 是 | 否 | 用户头像落盘使用的 MinIO Bucket 名称 |
| `account.avatar.maxBytes` | `number<bytes>` | `262144` | 是 | 否 | 单张头像二进制体积硬上限（字节，默认 256KB） |
| `account.avatar.minDimension` | `number<px>` | `16` | 是 | 否 | 头像最小合法像素宽高 |
| `account.avatar.maxDimension` | `number<px>` | `512` | 是 | 否 | 头像最大合法像素宽高 |

## 对象存储、向量库、SSH 与下载器 (`storage`)

MinIO 多集群客户端、Qdrant 向量库、SSH 远端执行节点、Aria2 与 qBittorrent RPC 配置。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `minio.defaultLabel` | `string` | `"default"` | 是 | 否 | 未命中路径 matcher 时默认使用的 MinIO 客户端标签 |
| `minio.clients` | `MinioClientConfig[]` | `***` | 是 | 是 | MinIO 客户端集群列表（含 host/port/凭证/matcher/defaultBucket/bucketMapping） |
| `qdrant.client.host` | `string` | — | 是 | 否 | Qdrant 向量数据库主机名 |
| `qdrant.client.port` | `number` | `443` | 是 | 否 | Qdrant 向量数据库端口 |
| `qdrant.client.apiKey` | `string` | — | 是 | 是 | Qdrant 访问 API Key |
| `ssh` | `Record<alias, SshNode>` | `{}` | 是 | 否 | 按主机别名索引的 SSH 连接节点配置（如 storage / fedora） |
| `ssh.<name>.host` | `string` | — | 是 | 否 | SSH 目标主机地址 |
| `ssh.<name>.port` | `number` | `22` | 是 | 否 | SSH 端口 |
| `ssh.<name>.username` | `string` | — | 是 | 否 | SSH 登录用户名 |
| `ssh.<name>.privateKey` | `string` | — | 是 | 是 | SSH 私钥内容 |
| `ssh.<name>.password` | `string` | — | 是 | 是 | SSH 登录密码（可选） |
| `ssh.<name>.passphrase` | `string` | — | 是 | 是 | SSH 私钥口令（可选） |
| `aria2.rpc.host` | `string` | — | 是 | 否 | Aria2 RPC 主机地址 |
| `aria2.rpc.port` | `number` | `6800` | 是 | 否 | Aria2 RPC 端口 |
| `aria2.rpc.secret` | `string` | — | 是 | 是 | Aria2 RPC 密钥 Token |
| `aria2.rpc.savePath` | `string` | — | 是 | 否 | Aria2 下载落盘目录 |
| `aria2.rpc.timeout` | `number<ms>` | `10000` | 是 | 否 | Aria2 RPC 请求超时时间（毫秒） |
| `qbit.rpc.host` | `string` | — | 是 | 否 | qBittorrent WebUI 主机地址 |
| `qbit.rpc.port` | `number` | — | 是 | 否 | qBittorrent WebUI 端口 |
| `qbit.rpc.username` | `string` | — | 是 | 否 | qBittorrent 登录用户名（可选） |
| `qbit.rpc.password` | `string` | — | 是 | 是 | qBittorrent 登录密码（可选） |
| `qbit.rpc.savePath` | `string` | — | 是 | 否 | qBittorrent 默认保存路径 |
| `qbit.rpc.timeout` | `number<ms>` | `10000` | 是 | 否 | qBittorrent WebUI RPC 请求超时时间（毫秒） |

## 调度任务、实时推送与 MCP 网关 (`schedule`)

定时任务启停与 Cron 覆盖、SSE / WebSocket 通道开关及 MCP 聚合网关配置。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `schedule` | `Record<jobKey, { enable?, cron? }>` | `{}` | 是 | 否 | 各定时任务启停开关与 Cron 表达式配置（按任务名动态索引，仅允许 enable / cron 子键） |
| `schedule.<name>.enable` | `boolean` | — | 是 | 否 | 是否启用该定时任务 |
| `schedule.<name>.cron` | `string<cron>` | — | 是 | 否 | 6 段或 5 段 node-schedule Cron 表达式 |
| `sse.disabled` | `string[]` | `[]` | 是 | 否 | 禁用的 SSE 通道名称列表（如 barrage） |
| `socket.disabled` | `string[]` | `[]` | 否 | 否 | 禁用的 WebSocket 频道名称列表 |
| `mcp.disabled` | `string[]` | `[]` | 否 | 否 | 禁用的 MCP 模块名称列表 |
| `mcp.gateway.enable` | `boolean` | `true` | 否 | 否 | 是否启用统一 MCP 聚合网关 |
| `mcp.gateway.path` | `string` | `"/mcp"` | 否 | 否 | MCP 聚合网关挂载路径 |
| `mcp.gateway.name` | `string` | `"node-server-mcp"` | 否 | 否 | MCP 聚合网关服务端名称标识 |
| `mcp.gateway.version` | `string` | `"1.0.0"` | 否 | 否 | MCP 聚合网关版本号 |
| `mcp.gateway.toolNameSeparator` | `string` | `"_"` | 否 | 否 | MCP 聚合网关工具命名空间分隔符 |

## 下游 AI 模型服务 (`ai`)

BGE-M3 向量嵌入、Sakura 日中翻译与 Qwen 通用大模型下游服务地址。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `down-stream.bge-m3.baseURL` | `url` | — | 是 | 否 | BGE-M3 向量嵌入服务 Base URL（不含 /v1/embeddings 后缀） |
| `down-stream.sakura.baseURL` | `url` | — | 是 | 否 | Sakura 日中翻译服务 Base URL（不含 /v1/chat/completions 后缀） |
| `down-stream.qwen.baseURL` | `url` | — | 是 | 否 | Qwen 通用大语言模型服务 Base URL |

## 业务领域配置（番剧 / 媒体 / 录播 / Clash / 爬虫 / 统计 / WOL） (`business`)

各业务模块运行参数、正则匹配规则、媒体进度、存储统计与局域网唤醒配置。

| 配置键 (`Key`) | 类型 | 默认值 | 热更新 | 敏感 | 说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `rss.convertMkvToMp4.enable` | `boolean` | `false` | 是 | 否 | 下载 MKV 番剧后是否自动转封装为 MP4 |
| `rss.extractMkvSubtitle.enable` | `boolean` | `false` | 是 | 否 | 下载 MKV 番剧后是否自动抽取内封字幕与字体 |
| `rss.semanticSearch.similarity` | `number(0-1)` | `0.5` | 是 | 否 | RSS 向量语义检索相似度阈值 |
| `rss.subscribeHandler.parallelNum` | `number` | `3` | 是 | 否 | RSS 订阅同步并发处理数 |
| `rss.subscribeHandler.everyHandleCount` | `number` | `30` | 是 | 否 | 每批处理 RSS 条目上限 |
| `rss.subscribeHandler.handleDelay` | `number<ms>` | `5000` | 是 | 否 | RSS 订阅批次处理间隔（毫秒） |
| `rss.regex.historyLimit` | `number` | `20` | 是 | 否 | RSS 正则历史记录保留条数上限 |
| `rss.matchers` | `RssMatcher[]` | `[]` | 是 | 否 | 支持的 RSS 站点源与关键词搜索模板列表 |
| `rss.awaitRssUpdating` | `regex[]` | `[]` | 是 | 否 | 在 RSS 更新执行期间需要串行等待互斥的接口路径列表 |
| `rss.episodeMatches` | `regex[]` | `[]` | 是 | 否 | 从种子标题提取集数的正则表达式优先级列表 |
| `rss.animeExtRegex` | `regex` | — | 是 | 否 | 番剧视频文件扩展名匹配正则 |
| `rss.subtitleExtRegex` | `regex` | — | 是 | 否 | 字幕文件扩展名匹配正则 |
| `rss.subtitleMatchers` | `regex[]` | `[]` | 是 | 否 | 中文字幕轨道优选匹配正则列表 |
| `rss.torrentSync.enable` | `boolean` | `true` | 是 | 否 | 是否启用下载任务种子状态巡检同步 |
| `rss.torrentSync.staleResolvingMinutes` | `number<min>` | `30` | 是 | 否 | 种子解析超时判定阈值（分钟） |
| `rss.episodeBackfill.batchSize` | `number` | `20` | 是 | 否 | AI 集数回填单批处理条数 |
| `rss.episodeBackfill.timeout` | `number<ms>` | `30000` | 是 | 否 | AI 集数回填单次推理超时时间（毫秒） |
| `rss.episodeBackfill.allowRange` | `boolean` | `true` | 是 | 否 | AI 集数识别是否允许合集范围表达（如 01-12） |
| `rss.episodeBackfill.autoRetryFailed` | `boolean` | `false` | 是 | 否 | 是否自动重试历史失败的集数识别记录 |
| `rss.episodeBackfill.autoIgnoreExtra` | `boolean` | `false` | 是 | 否 | 是否自动忽略 SP / PV 等非正片条目 |
| `rss.episodeBackfill.syncFallbackEnable` | `boolean` | `false` | 是 | 否 | 实时同步链路未命中正则时是否同步调用 AI 兜底 |
| `bangumi.token` | `string` | — | 是 | 是 | Bangumi API 访问 Access Token |
| `media.progress.prefix` | `string` | `"media"` | 否 | 否 | 播放进度 Redis Key 命名空间前缀 |
| `media.progress.ttlSeconds` | `expression<sec>` | `7776000` | 是 | 否 | 云端播放进度 TTL（秒，支持 mathjs 表达式，默认 90 天） |
| `media.progress.maxHistoryLimit` | `number` | `200` | 是 | 否 | 单用户保留的最大播放历史条数 |
| `media.progress.finishedThreshold` | `number(0.5-1)` | `0.95` | 是 | 否 | 判定视频已看完的播放进度比例阈值 |
| `media.aria2Upload.concurrency` | `number` | `3` | 是 | 否 | Aria2 完成文件转存 MinIO 的最大并发数 |
| `media.aria2Sync.enable` | `boolean` | `true` | 是 | 否 | 是否启用 Aria2 下载任务状态定时巡检 |
| `media.aria2Sync.staleUploadingMinutes` | `number<min>` | `60` | 是 | 否 | 上传中状态卡死超时回收阈值（分钟） |
| `media.aria2Sync.stalePreparedMinutes` | `number<min>` | `10` | 是 | 否 | 准备中状态（无在途下载任务）卡死超时回收阈值（分钟） |
| `bilive.host` | `string` | `"fedora"` | 是 | 否 | Bilive 录播机服务主机地址 |
| `bilive.port` | `number` | `20356` | 是 | 否 | Bilive 录播机端口 |
| `bilive.auth.username` | `string` | — | 是 | 否 | Bilive 接口 Basic Auth 用户名 |
| `bilive.auth.password` | `string` | — | 是 | 是 | Bilive 接口 Basic Auth 密码 |
| `bilive.uploadCategory` | `string` | `"record"` | 是 | 否 | 录播归档上传至媒体库使用的默认分类名 |
| `bilive.record.savePath` | `string` | `"/mnt/storage-0/bilive/recording"` | 是 | 否 | 录播机切片存储根目录 |
| `bilive.tagMapping` | `BiliveTagMapping[]` | `[]` | 是 | 否 | 按主播名自动附加媒体库标签的映射列表 |
| `clash.path.deployment` | `string` | — | 是 | 否 | Clash/Mihomo 线上发布配置目录 |
| `clash.path.persistence` | `string` | — | 是 | 否 | Clash 配置持久化根目录 |
| `clash.path.subscription` | `string` | — | 是 | 否 | Clash 原始订阅落盘目录 |
| `clash.path.concat` | `string` | — | 是 | 否 | Clash 合并产物目录 |
| `clash.path.backup` | `string` | — | 是 | 否 | Clash 配置发布前备份目录 |
| `clash.path.tailscale` | `string` | — | 是 | 否 | Clash Tailscale 规则目录 |
| `clash.deployment.mixin` | `Record<string, any>` | `{}` | 是 | 否 | 合并进 Clash 最终配置的 Mixin 覆盖段（含 controller/secret/rules 等） |
| `clash.subscription.sources` | `ClashSource[]` | `***` | 是 | 是 | 上游代理订阅源列表（含敏感订阅 URL） |
| `clash.concat.proxyFilters` | `string[]` | `[]` | 是 | 否 | 节点名称排除关键词列表 |
| `clash.concat.proxyGroupFilters` | `string[]` | `[]` | 是 | 否 | 代理分组排除名称列表 |
| `clash.concat.excludeKeys` | `string[]` | `[]` | 是 | 否 | 合并订阅时剔除的上游顶层配置键 |
| `clash.concat.fallbackUrl` | `url` | `"http://www.gstatic.com/generate_204"` | 是 | 否 | 代理测速与健康检查默认 URL |
| `clash.concat.groupMapping` | `Record<group, string[]>` | `{}` | 是 | 否 | 按关键词将节点归类至地区分组的映射表 |
| `clash.backup.fileLimit` | `number` | `10` | 是 | 否 | Clash 历史备份文件最大保留份数 |
| `tailscale.enable` | `boolean` | `false` | 是 | 否 | 是否启用 Tailscale Auth-Key 动态托管与只读机器巡检 |
| `tailscale.apiBaseUrl` | `url` | `"https://api.tailscale.com"` | 是 | 否 | Tailscale REST API v2 基础地址 |
| `tailscale.tailnet` | `string` | `"-"` | 是 | 否 | 目标 Tailnet 标识（默认 "-" 表示当前 OAuth Client 所属主 Tailnet） |
| `tailscale.managedTag` | `string` | `"tag:mihomo-client"` | 是 | 否 | 唯一受管的 Tailscale ACL Tag（仅查询与操作该 Tag 下的 Auth-Key 与机器） |
| `tailscale.keyDescriptionPrefix` | `string` | `"ns-mihomo-"` | 是 | 否 | 托管 Auth-Key 的描述前缀（仅允许字母、数字、空格与连字符，用于识别本服务签发的密钥） |
| `tailscale.useProxy` | `boolean` | `true` | 是 | 否 | 访问 Tailscale API 时是否复用全局 axios.proxy 代理 |
| `tailscale.timeoutMs` | `number<ms>` | `10000` | 是 | 否 | Tailscale API 单次请求超时时间（毫秒） |
| `tailscale.oauth.clientId` | `string` | `***` | 是 | 是 | Tailscale OAuth Client ID（仅通过私有配置或 K3S ConfigMap 注入） |
| `tailscale.oauth.clientSecret` | `string` | `***` | 是 | 是 | Tailscale OAuth Client Secret（仅通过私有配置或 K3S ConfigMap 注入） |
| `tailscale.keyDefaults.reusable` | `boolean` | `true` | 是 | 否 | 新签发 Auth-Key 默认是否可复用（经常重连场景默认开启） |
| `tailscale.keyDefaults.ephemeral` | `boolean` | `true` | 是 | 否 | 新签发 Auth-Key 默认是否为临时节点（离线自动清理） |
| `tailscale.keyDefaults.preauthorized` | `boolean` | `true` | 是 | 否 | 新签发 Auth-Key 默认是否免审批自动授权入网 |
| `tailscale.keyDefaults.expirySeconds` | `number<s>` | `7776000` | 是 | 否 | 新签发 Auth-Key 默认有效期秒数（3600 ~ 7776000，默认 90 天） |
| `tailscale.rotation.renewBeforeDays` | `number<days>` | `7` | 是 | 否 | Auth-Key 距离过期不足指定天数时自动触发轮换 |
| `tailscale.rotation.oldKeyGraceHours` | `number<hours>` | `24` | 是 | 否 | 轮换新 Key 后旧 Key 保留宽限期小时数（到期后再自动吊销） |
| `tailscale.machineScan.staleOfflineDays` | `number<days>` | `14` | 是 | 否 | 受管标签机器连续离线达到该天数后标记为疑似僵尸机（亦作为定时自动清理离线阈值） |
| `tailscale.machineCleanup.enable` | `boolean` | `false` | 是 | 否 | 是否开启定时自动清理受管标签离线僵尸机器（false 时定时任务仅只读巡检，不影响管理员手动删除） |
| `tailscale.machineCleanup.dryRun` | `boolean` | `true` | 是 | 否 | 定时清理演练开关（true 时仅筛选并写入审计记录，不调用 Tailscale DELETE 接口） |
| `tailscale.machineCleanup.maxDeletePerRun` | `number` | `5` | 是 | 否 | 单次定时清理允许删除的最大机器数熔断上限（超出则整批中止不删并告警） |
| `tailscale.machineCleanup.protectedHostnames` | `string[]` | `[]` | 是 | 否 | 静态受保护主机名白名单（大小写不敏感，跳过定时自动清理） |
| `crawl.browser.headless` | `boolean` | `true` | 是 | 否 | Puppeteer 爬虫浏览器是否无头运行 |
| `crawl.browser.executablePath` | `string` | — | 是 | 否 | Chromium 可执行文件路径（缺省自动读取环境变量或按运行环境探测） |
| `crawl.browser.idleTimeout` | `number<ms>` | `300000` | 是 | 否 | 爬虫浏览器空闲自动回收超时（毫秒） |
| `crawl.browser.proxy` | `string` | — | 是 | 否 | 爬虫浏览器代理地址 |
| `crawl.browser.args` | `string[]` | `[]` | 是 | 否 | Chromium 额外启动参数 |
| `crawl.browser.blockResources` | `string[]` | `["image","font","media"]` | 是 | 否 | 要拦截阻断的资源类型列表（仅建议 image/font/media，script/document/xhr 等会被强制忽略） |
| `crawl.hanime1.skipInside` | `boolean` | `false` | 是 | 否 | 抓取时是否跳过里区内容 |
| `crawl.hanime1.skipDance` | `boolean` | `false` | 是 | 否 | 抓取时是否跳过 Dance 分区 |
| `crawl.hanime1.ignoreAuthorExists` | `boolean` | `false` | 是 | 否 | 是否忽略作者存在性判断：false=仅抓取作者已存在的视频；true=不限作者是否已存在 |
| `crawl.hanime1.concurrency` | `number` | `2` | 是 | 否 | 爬取并发度（建议 1~3，过高易触发 Cloudflare 限流） |
| `crawl.hanime1.saveBatchSize` | `number` | `5` | 是 | 否 | 增量入库批次大小（抓到指定数量即先入库，不再等全部抓完） |
| `crawl.hanime1.maxDurationMs` | `number<ms>` | `0` | 是 | 否 | 单次抓取最长运行时长（毫秒，0 表示不限制；超时后自动中止并保留已抓数据） |
| `crawl.hanime1.flushPath` | `string[]` | `[]` | 是 | 否 | 定时增量抓取的目标页面路径列表 |
| `statistics.scanOptions` | `StorageScanOption[]` | `[]` | 是 | 否 | MinIO 存储统计扫描的数据库与表/列配置清单 |
| `statistics.bucketUsage.statQueryBatch` | `number` | `10` | 是 | 否 | 并发查询 MinIO 对象 Stat 的批次大小 |
| `statistics.bucketUsage.backfillBatch` | `number` | `100` | 是 | 否 | 回填 object_size 的写库批次大小 |
| `statistics.bucketUsage.scanBatchSize` | `number` | `2000` | 是 | 否 | 分页扫描统计记录单批条数 |
| `statistics.houseKeep.enable` | `boolean` | `true` | 是 | 否 | 是否启用存储统计历史快照过期清理 |
| `statistics.houseKeep.expire` | `expression<ms>` | `2592000000` | 是 | 否 | 存储统计快照保留时长（毫秒，默认 30 天） |
| `wakeOnLan.broadcast` | `string \| null` | — | 是 | 否 | 局域网 WOL 广播地址（可选） |
| `wakeOnLan.hosts` | `WolHost[]` | `[]` | 是 | 否 | 支持局域网唤醒/远程控制的主机列表（可选） |

