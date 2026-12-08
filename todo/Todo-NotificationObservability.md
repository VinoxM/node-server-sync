# Notification 事件常量化与告警根因可观测性增强方案 (`node-server`)

> 本文档为 `node-server` 通知中心的二阶段增强设计：在 [`todo/Todo-NotificationRebuild.md`](./Todo-NotificationRebuild.md) 领域事件收敛的基础上，完成 **事件/级别/频道常量化**、**`traceId` 与 `level` 统一注入**、**核心告警根因上下文补齐**、**历史裸字符串报错收口** 及 **运维倒序查询与索引优化**，使每条告警既能直接定位根因，又能无缝对接后续 `ops` MCP 巡检体系。

---

## 一、现状问题与设计目标

### 1. 现状痛点
1. **事件名散落硬编码**：9 个已收敛的领域 `event` 全部以字面量分散在业务代码中，缺少单一事实源，易拼写漂移，且无法为后续 MCP `list_notifications` 自动生成枚举 Schema。
2. **关键告警缺少根因信息**：
   - `rssTaskService` 解析异常告警只发 `"剧集解析失败，请手动介入处理"` 和 `taskId`，丢弃了已经捕获到的 `error.message`、番剧名与失败集数原因；
   - `mediaMinioStateService` 重试超限/超时告警只有 `minioId` 和次数，缺少 `videoId` 与最后一次失败原因 `lastError`；
   - `bangumiImagesService` 在**全部失败**（`complete === 0 && failed > 0`）时静默不发通知，且缺少失败 ID 抽样；
   - `scheduleDispatcher` 在定时任务重试耗尽彻底失败时仅写日志，**未发任何告警通知**（可观测盲区）。
3. **7 组细粒度报错仍为裸字符串**：落库为 `event='message'`、`extra=null`、`createBy='Server'`，按领域 `event` 查告警时会被漏掉。
4. **缺少 `traceId` 与统一 `level`**：无法从告警记录一键反查服务端详细日志流，也无法按 `warn`/`error` 快速筛选真正的故障告警。
5. **查询与索引偏向 WebSocket 游标**：`channel_notification` 表尚无组合索引，且 `notificationRep` 仅有增量游标查询 `selectNotification(id > lastId)`，缺少面向运维排查的“按级别/事件/关键词倒序查最近 N 条”接口。

### 2. 设计原则
- **前端渲染零破坏**：保持既有 `event` 字符串值、`extra.action` 语义与 WebSocket 广播格式完全向后兼容，新增字段仅以增量方式写入 `extra`（`magic-book` 桌面端现有卡片组件零改动即可兼容）。
- **安全摘要 + Trace 指针（对齐 `AGENTS.md`）**：通知会广播给前端并落库，禁止将原始堆栈、敏感 URL Token/密码写入通知；统一经脱敏截断工具生成 `errorSummary`，完整堆栈留在服务端日志中并通过 `extra.traceId` 关联。
- **遵循领域收敛原则**：所有遗留裸字符串收口到既有领域事件 + 新增的 `schedule-job` 事件，不产生碎片化事件名。

---

## 二、统一常量与标准载荷契约

### 1. 新增常量注册表 (`src/modules/notification/constants/notificationConst.js`)

```js
/** 通知频道常量 */
export const NOTIFICATION_CHANNEL = Object.freeze({
    DEFAULT: '__default_channel',
    NOTIFICATION: 'notification',
    RSS_SUBSCRIPTION: 'rssSubscription'
});

/** 通知严重级别枚举 */
export const NOTIFICATION_LEVEL = Object.freeze({
    INFO: 'info',
    SUCCESS: 'success',
    WARN: 'warn',
    ERROR: 'error'
});

/** 统一收敛的业务事件枚举（单一事实源） */
export const NOTIFICATION_EVENT = Object.freeze({
    MESSAGE: 'message',
    BILIVE_STREAM: 'bilive-stream',
    MEDIA_CRAWL: 'media-crawl',
    MEDIA_MINIO: 'media-minio',
    ANIME_RSS_TASK: 'anime-rss-task',
    ANIME_RSS_SUBSCRIBE: 'anime-rss-subscribe',
    BANGUMI_IMAGE: 'bangumi-image',
    CLASH_SUBSCRIBE: 'clash-subscribe',
    KURO_GAME_SIGN: 'kuro-game-sign',
    SYSTEM_CONFIG: 'system-config',
    SCHEDULE_JOB: 'schedule-job'      // [新增] 定时任务最终失败告警
});
```

同时在同一文件导出 `NOTIFICATION_EVENT_META`（含每个事件的 `label`、`description`、`actions`），供日志展示与后续 `ops` MCP 工具 Schema 自动生成描述使用。

### 2. 标准化 `extra` 根因字段约定
对于所有 `level` 为 `warn` / `error` 的告警类通知，约定在 `extra` 中使用统一字段名（按场景按需填充）：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `action` | `string` | 领域内细分动作（如 `resolve-failed`、`retry-exceeded`、`upload-failed`、`failed`） |
| `level` | `'info' \| 'success' \| 'warn' \| 'error'` | 统一严重级别（`pushNotification` 自动兜底为 `'info'`） |
| `traceId` | `string` | `pushNotification` 自动从 `Tracer.getTraceId()` 注入（非 `'-'` 时写入），用于反查服务端完整日志 |
| `stage` | `string` | 故障发生环节（如 `download`、`resolve`、`subtitle`、`minio-upload`、`aria2-complete`、`schedule-run`） |
| `errorCode` | `string` | 稳定错误分类码（如 `MINIO_CLIENT_NOT_READY`、`URI_UNRESOLVABLE`、`RETRY_EXCEEDED`、`JOB_FAILED`） |
| `errorSummary` | `string` | 脱敏且长度受控（≤ 300 字符）的安全错误摘要，绝不含堆栈与敏感凭据 |
| 业务定位 ID | `number \| string` | 如 `taskId`、`minioId`、`videoId`、`roomId`、`jobName`、`failedIds` 等 |

---

## 三、`pushNotification` 底座增强与脱敏保护

### 1. 新增告警摘要脱敏工具 (`src/modules/notification/utils/notificationUtil.js`)
- `sanitizeAlertSummary(errOrMsg, maxLen = 300)`：
  1. 提取优先级：`err?.msg`（业务可控文案）→ `err?.message`（仅取首行，去堆栈）→ `String(err)`；
  2. 敏感信息脱敏正则替换：
     - 遮蔽 `Bearer <token>`、`mbt_<token>`、URL 查询参数中的 `token=` / `secret=` / `key=` / `password=` / `auth=` / `sign=` 等敏感字段；
     - 去除换行与多余空白并截断至 `maxLen`（超出追加 `...`）。
- `safeSerializeExtra(extra, maxBytes = 4800)`：
  - `channel_notification.extra` 列定义为 `varchar(5000)`；序列化超过上限时保留核心定位字段（`action`, `level`, `traceId`, `stage`, `errorCode`, `errorSummary` 及主要 ID），裁剪大数组（如 `videos` / `failedDetails`）并标记 `truncated: true`，防止入库截断导致 JSON 损坏。

### 2. 改造 [`src/api/sockets/notification.js`](../src/api/sockets/notification.js)
在 `pushNotification(payload, createBy)` 统一入口自动完成：
1. **自动采集 `traceId`**：调用 `Tracer.getTraceId()`，若非 `'-'` 且 `extra.traceId` 未显式设置，自动注入 `extra.traceId`；
2. **统一 `level` 归一化**：若 `payload` 为结构化对象，`extra` 归一化为对象并确保 `extra.level` 落在 `NOTIFICATION_LEVEL` 合法值内（未指定时默认 `'info'`）；
3. **安全序列化保护**：落库前对 `extra` 长度做安全收敛保护（兼容现有纯字符串调用，纯字符串且存在 `traceId` 时亦可自动附带 `{ level: 'info', traceId }`）。

---

## 四、核心告警根因补齐与遗留调用收口清单

### 1. 五处高优先级告警根因补齐

| 模块与文件 | 改造内容 |
| :--- | :--- |
| **定时任务调度器**<br>[`src/jobs/scheduleDispatcher.js`](../src/jobs/scheduleDispatcher.js#L423-L425) | 在 `#runAttempt` 重试全部耗尽（`else` 分支且非主动 `abort`）时，推送 `NOTIFICATION_EVENT.SCHEDULE_JOB` 告警：`{ action: 'failed', level: 'error', jobName, jobTitle, attempts: attempt, maxRetry: maxCount, durationMs, errorSummary: sanitizeAlertSummary(ex) }`（加防重入/异常捕获，通知失败不影响调度器主流程）。 |
| **番剧 RSS 解析**<br>[`src/modules/anime/service/rss/rssTaskService.js`](../src/modules/anime/service/rss/rssTaskService.js#L279-L297) | ① `runResolveTaskWithGuard` 捕获异常时，补充 `errorSummary: sanitizeAlertSummary(error)`、`stage: 'resolve'`、`rssSubsId`、`rssResultId`，并在 `message` 中带上精简原因；<br>② `resolveTaskEpisode` 循环中收集 `failedDetails`（最多保留前 5 条 `{ fileName, reason, errorSummary }`），在 `partially-complete` / `resolve-failed` 通知的 `extra` 中附带 `animeName: rssSubs?.name` 与 `failedDetails`；<br>③ `resolve-stale` 补充 `staleMinutes` 与 `stage: 'resolve'`。 |
| **MinIO 自动重试**<br>[`src/modules/media/service/minio/mediaMinioStateService.js`](../src/modules/media/service/minio/mediaMinioStateService.js#L215-L258)<br>[`mediaMinioRetryStore.js`](../src/modules/media/service/minio/mediaMinioRetryStore.js) | ① `MinioRetryRecord` 扩展可选字段 `lastError?: string`、`lastStage?: string`（Redis JSON 序列化天然兼容旧记录，无需清库）；每次进入失败重试时记录脱敏后的 `lastError`；<br>② 触发 `retry-exceeded` / `timeout-exceeded` 告警时，补充查询关联 `videoId`、`type`（视频/封面），并在 `extra` 中附带 `videoId`、`type`、`lastStage`、`errorSummary: record.lastError`。 |
| **Bangumi 封面同步**<br>[`src/modules/anime/service/bangumi/bangumiImagesService.js`](../src/modules/anime/service/bangumi/bangumiImagesService.js#L119-L131) | ① 触发条件从 `completeIds.size > 0` 改为 `completeIds.size > 0 \|\| failedIds.size > 0`，消除全部失败时静默不告警的漏报；<br>② `failedIds.size > 0` 时设置 `level: completeIds.size === 0 ? 'error' : 'warn'`，并在 `extra` 中附带 `failedIdsSample`（最多前 10 个 ID）。 |
| **全量已有结构化通知替换常量** | 将 `kuroSignSchedule.js`、`k8sContext.js`、`bangumiImagesService.js`、`rssTaskService.js`、`rssScheduleService.js`、`clashSubscribeService.js`、`hanime1/index.js`、`biliveStreamService.js`、`mediaMinioStateService.js` 中全部 9 处硬编码 `event: '...'` 替换为 `NOTIFICATION_EVENT.XXX`，补全缺失的 `level`。 |

### 2. 遗留裸字符串告警收口映射（7 组文件）

全部收口至既有领域事件（保持 `extra.action` 语义清晰、带 `level` 与定位 ID）：

| 原文件与位置 | 收敛后 `event` | `extra.action` | `extra.level` | 补充定位上下文 |
| :--- | :--- | :--- | :--- | :--- |
| [`rssEpisodeService.js:514,568`](../src/modules/anime/service/rss/rssEpisodeService.js#L514) | `anime-rss-task` | `minio-upload-failed` | `error` | `stage: 'minio-upload'`, `errorCode: 'MINIO_CLIENT_NOT_READY'` |
| [`rssSubtitleService.js:323,414`](../src/modules/anime/service/rss/rssSubtitleService.js#L323) | `anime-rss-task` | `subtitle-upload-failed` | `error` | `stage: 'subtitle-upload'`, `errorCode: 'MINIO_CLIENT_NOT_READY'` |
| [`mediaMinioIoService.js:85,169`](../src/modules/media/service/minio/mediaMinioIoService.js#L85) | `media-minio` | `io-failed` | `error` | `minioId`, `stage: 'minio-io'`, `errorSummary` |
| [`mediaMinioService.js:204`](../src/modules/media/service/mediaMinioService.js#L204) | `media-minio` | `status-update-failed` | `warn` | `minioId`, `stage: 'manual-status'`, `errorSummary` |
| [`mediaMinioStateService.js:450`](../src/modules/media/service/minio/mediaMinioStateService.js#L450) | `media-minio` | `uri-unresolvable` | `warn` | `minioId`, `videoId`, `typeDesc`, `errorCode: 'URI_UNRESOLVABLE'` |
| [`mediaTaskService.js:263`](../src/modules/media/service/mediaTaskService.js#L263) | `media-minio` | `aria2-minio-missing` | `error` | `gid`, `minioId`, `stage: 'aria2-complete'`, `errorCode: 'MINIO_NOT_FOUND'` |
| [`biliveFileService.js:41,58`](../src/modules/media/service/bilive/biliveFileService.js#L41)<br>[`biliveStreamService.js:109,115,120,297`](../src/modules/media/service/bilive/biliveStreamService.js#L109)<br>[`biliveSessionService.js:51,66`](../src/modules/media/service/bilive/biliveSessionService.js#L51) | `bilive-stream` | `record-anomaly` | `warn` | `subType`（`file`/`stream`/`session`）、`roomId`、`sessionId`、`errorSummary` |

---

## 五、数据库索引与运维查询能力增强

### 1. `channel_notification` 索引与幂等升迁 SQL
按 `AGENTS.md` 规范，同步更新 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml)（`socket` 库 `channel_notification` 表）并在 `resource/execution/<YYYYMMDD_HHMMSS>/socket_notification_index.sort_1.sql` 提供幂等升迁 SQL（不修改 SQLite `journal_mode`）：

```sql
CREATE INDEX IF NOT EXISTS `idx_channel_notification_ch_ev_id`
  ON `channel_notification` (`channel`, `event`, `id`);

CREATE INDEX IF NOT EXISTS `idx_channel_notification_ev_id`
  ON `channel_notification` (`event`, `id`);
```

### 2. 新增运维倒序查询方法 (`notificationRep.js` & `notificationService.js`)
保留原有 WebSocket 增量游标方法 `selectNotification` / `getNotification` 不变，新增面向运维排查与后续 `ops` MCP 的 `queryNotifications(options)`：
- **支持入参**：
  - `channel`（默认 `'notification'`，可传 `'all'` 查全部频道）；
  - `event`（精确过滤单个事件名，来自 `NOTIFICATION_EVENT`）；
  - `levels`（可选数组，如 `['warn', 'error']`，通过安全解析 `extra` 或 `json_extract(extra, '$.level')` 过滤）；
  - `keyword`（按 `title` / `message` / `extra` 关键词筛选）；
  - `traceId`（按 `traceId` 精确反查关联通知）；
  - `sinceHours` / `sinceTime`（时间窗口筛选，如最近 24 小时）；
  - `limit`（默认 `20`，上限 `100`），按 `id DESC` 倒序返回，并自动将 `extra` 解析为对象返回。
- **索引验证**：单测中使用隔离临时 SQLite 库对 `queryNotifications` 与 `selectNotification` 执行 `EXPLAIN QUERY PLAN`，确认命中新增索引。

---

## 六、代码变更全景

```text
node-server/
├── resource/
│   ├── application-sqlite.yaml                               # [修改] channel_notification 表补充组合索引 DDL
│   └── execution/<YYYYMMDD_HHMMSS>/
│       └── socket_notification_index.sort_1.sql              # [新增] 幂等建索引升迁脚本
├── src/
│   ├── api/sockets/
│   │   └── notification.js                                   # [修改] 自动注入 traceId、归一化 level、安全序列化 extra
│   ├── jobs/
│   │   ├── scheduleDispatcher.js                             # [修改] 定时任务重试耗尽彻底失败时发送 schedule-job 告警
│   │   └── schedule/kuroSignSchedule.js                      # [修改] 引用 NOTIFICATION_EVENT 常量
│   ├── core/context/
│   │   └── k8sContext.js                                     # [修改] 引用 NOTIFICATION_EVENT 常量
│   └── modules/
│       ├── notification/
│       │   ├── constants/notificationConst.js                # [新增] NOTIFICATION_EVENT / LEVEL / CHANNEL / META 常量表
│       │   ├── utils/notificationUtil.js                     # [新增] sanitizeAlertSummary 脱敏与 safeSerializeExtra 截断
│       │   ├── repository/notificationRep.js                 # [修改] 引用频道常量 + 新增 queryNotifications 倒序检索
│       │   └── service/notificationService.js                # [修改] 暴露 queryNotifications（自动解析 extra 与参数兜底）
│       ├── anime/service/
│       │   ├── bangumi/bangumiImagesService.js               # [修改] 全部失败告警修复 + failedIdsSample + 常量化
│       │   └── rss/
│       │       ├── rssTaskService.js                         # [修改] 补齐 errorSummary / animeName / failedDetails + 常量化
│       │       ├── rssScheduleService.js                     # [修改] 引用 NOTIFICATION_EVENT 常量
│       │       ├── rssEpisodeService.js                      # [修改] 裸字符串收口至 anime-rss-task
│       │       └── rssSubtitleService.js                     # [修改] 裸字符串收口至 anime-rss-task
│       ├── clash/service/
│       │   └── clashSubscribeService.js                      # [修改] 引用 NOTIFICATION_EVENT 常量
│       └── media/service/
│           ├── mediaMinioService.js                          # [修改] 裸字符串收口至 media-minio
│           ├── mediaTaskService.js                           # [修改] 裸字符串收口至 media-minio
│           ├── crawl/hanime1/index.js                        # [修改] 引用 NOTIFICATION_EVENT 常量
│           ├── bilive/
│           │   ├── biliveFileService.js                      # [修改] 裸字符串收口至 bilive-stream (record-anomaly)
│           │   ├── biliveStreamService.js                    # [修改] 常量化 + 裸字符串收口至 bilive-stream
│           │   └── biliveSessionService.js                   # [修改] 裸字符串收口至 bilive-stream (record-anomaly)
│           └── minio/
│               ├── mediaMinioRetryStore.js                   # [修改] 扩展 lastError / lastStage 可选字段
│               ├── mediaMinioStateService.js                 # [修改] 记录 lastError、重试告警补齐 videoId/lastError + 裸字符串收口
│               └── mediaMinioIoService.js                    # [修改] 裸字符串收口至 media-minio
└── test/
    └── notificationObservability.test.js                     # [新增] 隔离临时库单测（脱敏、traceId 注入、倒序查询、索引命中、告警结构）
```

---

## 七、分阶段实施计划与验证 Checklist

### Phase 1: 常量注册表、脱敏工具与数据库索引
- [x] **1.1** 新建 `src/modules/notification/constants/notificationConst.js`（`NOTIFICATION_CHANNEL`、`NOTIFICATION_LEVEL`、`NOTIFICATION_EVENT`、`NOTIFICATION_EVENT_META`）。
- [x] **1.2** 新建 `src/modules/notification/utils/notificationUtil.js`（`sanitizeAlertSummary` 敏感信息脱敏与截断、`safeSerializeExtra` 防超长截断）。
- [x] **1.3** 更新 `resource/application-sqlite.yaml` 的 `channel_notification` 索引，并在 `resource/execution/20261207_153000/` 创建幂等升迁 SQL `socket_notification_index.sort_1.sql`。
- [x] **1.4** 改造 `src/api/sockets/notification.js`：在 `pushNotification` 中自动注入 `Tracer.getTraceId()`、归一化 `level` 并应用 `safeSerializeExtra`。
- [x] **1.5** 升级 `notificationRep.js` 与 `notificationService.js`，新增 `queryNotifications`（支持按 `event`、`levels`、`keyword`、`traceId`、`sinceHours`、`limit` 倒序查询）与 `listNotificationEventMeta`。

### Phase 2: 核心告警根因补齐与定时任务失败兜底
- [x] **2.1** 改造 `scheduleDispatcher.js`：定时任务重试耗尽最终失败时发送 `schedule-job` 错误告警（带 `jobName`、`attempts`、`errorSummary`）。
- [x] **2.2** 改造 `rssTaskService.js`：解析失败/部分失败/超时告警补齐 `animeName`、`stage`、`errorSummary` 与 `failedDetails` 抽样。
- [x] **2.3** 改造 `mediaMinioRetryStore.js` 与 `mediaMinioStateService.js`：重试记录持久化 `lastError`/`lastStage`，超限/超时告警补齐 `videoId`、`typeDesc`、`lastError`。
- [x] **2.4** 改造 `bangumiImagesService.js`：修复全量失败不告警问题，补充 `level` 与 `failedIdsSample`。

### Phase 3: 全量事件常量化与遗留裸字符串收口
- [x] **3.1** 将 9 处既有结构化通知调用统一切换为引用 `NOTIFICATION_EVENT` 与 `NOTIFICATION_LEVEL`。
- [x] **3.2** 将 7 组遗留纯字符串 `pushNotification(msg)` 全部收口为对应领域结构化事件（`anime-rss-task`、`media-minio`、`bilive-stream`）。

### Phase 4: 语法校验与隔离自动化测试
- [x] **4.1** 对所有新增与修改文件执行 `node --check` 语法校验，并全局扫描确认无遗漏的硬编码 `event:` 字符串或裸字符串告警。
- [x] **4.2** 编写并运行隔离临时库单测 `test/notificationObservability.test.js`：
  - [x] 验证 `sanitizeAlertSummary` 剥离堆栈与 `Bearer`/`mbt_`/URL Token 凭据；
  - [x] 验证 `safeSerializeExtra` 超长载荷裁剪后仍为合法 JSON 且保留核心定位字段；
  - [x] 验证 `pushNotification` 在 `Tracer.run` 内自动注入 `traceId` 与默认 `level`；
  - [x] 验证 `queryNotifications` 按 `event`、`levels`、`traceId`、`keyword` 倒序检索；
  - [x] 对 `channel_notification` 关键查询执行 `EXPLAIN QUERY PLAN` 确认命中新增索引。
- [x] **4.3** 验证 `magic-book` 桌面端 WebSocket 通知卡片展示兼容性（已验证通过）。
