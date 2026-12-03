# RSS 种子下载、剧集入库与失败重试链路改造方案

## 背景与核心目标

当前番剧 RSS 下载与剧集入库链路存在以下核心痛点：

1. **qBittorrent 关联机制冗余且有隐患**：每个任务动态创建 `query:<uuid>` Tag，易产生僵尸 Tag；`getUUIDByTorrentInfo` 硬编码取第 0 个 Tag；`addTorrent` 的 `setTimeout(1000)` 兜底返回 `{ uuid }` 与 `addRssTask` 中的 `typeof res === 'string'` 判断不匹配，偶发写入 `uuid = "undefined"`。
2. **控制面分裂在外部回调脚本中**：`push_to_node.sh` 同时承担状态流转和 `mc mv` 上传，存在 `while true` 无限重试僵尸进程、`|` 分隔符切坏含 `|` 的文件名、网关 504 超时重入、`mc mv` 成功但状态上报丢失、与 `retryFailedEpisode` 两套上传通道割裂等问题。
3. **`rss_episode_failed` 状态机与重试逻辑有缺陷**：
   - `reason` 混用为处理状态（`SUCCESS = '3'`），修复后丢失原始失败原因；
   - 无 `(rss_task_id, file_name)` 唯一约束，重复解析产生脏数据；
   - `retryFailedEpisode` 缺少防重入锁、先抽字幕/转码再解析集数（顺序倒置）、且上传 MinIO 失败遗留的 `rss_episode(FAILED)` 会导致下次重试死锁成 `EPISODE_EXISTS`；
   - `resolveTaskEpisode` 缺少单文件 `try/catch`，单文件异常会直接中断整包任务。
4. **长尾非标命名需人工维护正则/手动补齐**：线上 11,014 条 `rss_result` 中现有正则单集覆盖率达 `99.74%`，剩余约 `1.61%` 的非标命名/合集/特典适合异步交给集群内本地小模型（Qwen2.5-3B）兜底。

**改造核心原则**：
* **固定分类/单 Tag + InfoHash 主键** 取代“一任务一 UUID Tag”；
* **编排权收回 `node-server`**（定时轮询为主兜底 + 可选极简回调加速，统一走服务端上传 MinIO）；
* **统一单文件处理流水线**（正常解析与失败重试复用同一逻辑，幂等 + 单文件隔离）；
* **确定性正则走主链路 + 本地 Qwen2.5-3B 异步兜底失败记录**。

---

## 一、数据库表结构改造

> 涉及配置：`resource/application-sqlite.yaml` 及 `resource/execution/` 新增迁移脚本。

### 1.1 `rss_torrent_task`
- [x] 新增审计与排障字段：`create_time DATETIME`、`update_time DATETIME`、`error_message TEXT DEFAULT NULL`。
- [x] 新增索引：
  - `CREATE INDEX idx_rss_tt_hash ON rss_torrent_task(torrent_hash);`（回调按 InfoHash 秒查）
  - `CREATE INDEX idx_rss_tt_status ON rss_torrent_task(status);`（轮询按状态扫描 `DOWNLOADING` / 超时 `RESOLVING`）
- [x] `torrent_uuid` 过渡期保留为可空以兼容历史记录，新任务不再依赖 `query:<uuid>`。

### 1.2 `rss_episode_failed`
- [x] 拆分处理状态 `status` 与原始失败原因 `reason`，并增加幂等约束与排障/AI 字段：

```sql
CREATE TABLE rss_episode_failed (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `rss_task_id` INTEGER NOT NULL,
  `rss_subs_id` INTEGER NOT NULL,
  `episode` VARCHAR(10) DEFAULT NULL,
  `minio_link` VARCHAR(500) DEFAULT NULL,
  `root_path` VARCHAR(500) NOT NULL,
  `file_name` VARCHAR(500) NOT NULL,
  `status` VARCHAR(2) NOT NULL DEFAULT '0',        -- 0=PENDING, 1=RETRYING, 2=RESOLVED, 3=IGNORED
  `reason` VARCHAR(4) NOT NULL,                    -- 仅存原始失败码(-4/-3/-2/-1/0/1/2)，修复后不覆盖
  `error_message` TEXT DEFAULT NULL,               -- 具体报错信息或 SSH 退出码
  `retry_count` INTEGER NOT NULL DEFAULT 0,        -- 重试次数
  `ai_episode` VARCHAR(10) DEFAULT NULL,           -- 可选：本地小模型建议集数
  `ai_status` INTEGER NOT NULL DEFAULT 0,          -- 可选：0=未尝试, 1=已识别, 2=无法识别(防重复推理)
  `create_time` DATETIME NOT NULL,
  `update_time` DATETIME DEFAULT NULL,
  CONSTRAINT `idx_rss_epf_task_file` UNIQUE (`rss_task_id`, `file_name`)
);
CREATE INDEX `idx_rss_epf_subs_id` ON rss_episode_failed(`rss_subs_id`);
CREATE INDEX `idx_rss_epf_task_id` ON rss_episode_failed(`rss_task_id`);
CREATE INDEX `idx_rss_epf_status` ON rss_episode_failed(`status`);
```

- [x] 存量数据迁移：原 `reason = '3'` 的记录迁为 `status = '2'`（`RESOLVED`），其余迁为 `status = '0'`（`PENDING`）。

### 1.3 `rss_episode`
- [x] DDL 保持 `UNIQUE (rss_subs_id, episode)` 不变；在仓储层调整查重/写入语义，允许覆写此前上传失败残留的 `status = '2' (FAILED)` 占位行。

---

## 二、常量与状态机重构

> 涉及文件：`src/modules/anime/constants/rssTaskStatusConst.js`

- [x] 新增失败记录处理状态枚举：
  - `EPISODE_FAILED_STATUS = { PENDING: '0', RETRYING: '1', RESOLVED: '2', IGNORED: '3' }`
- [x] 清理 `EPISODE_FAILED_REASON`：
  - 移除混用的 `SUCCESS: '3'`（修复态统一由 `status` 表达）；
  - 补充 `UPLOAD_MINIO_FAILED: '-4'`（覆盖上传 MinIO 失败入异常表）。
- [x] 调整禁止重试判定为按状态判断：`CAN_NOT_RETRY_FAILED_EPISODE_STATUS = [RESOLVED, RETRYING]`。
- [x] 收敛 `TASK_STATUS` 流转：`DOWNLOADING` → `RESOLVING` → `COMPLETE` / `PARTIALLY_COMPLETE` / `RESOLVE_FAILED`（不再依赖外部脚本中转 `UPLOADING`）。

---

## 三、qBittorrent 客户端层改造

> 涉及文件：`src/modules/download/qbitorrentService.js`

- [x] 新增 `extractInfoHash(torrent)`：下发磁力链前直接从 `btih:<hash>` 提取标准化小写 40 位 InfoHash（如支持 `.torrent` URL 可本地拉取计算 Hash）。
- [x] 重构 `addTorrent`：
  - 移除 `generateQueryTag`、`getUUIDByTorrentInfo`、`deleteTag` 以及 `setTimeout(1000)` 盲等逻辑；
  - 统一只打固定业务隔离标识：`category: 'Anime'` + 固定单 Tag `tags: 'node-server'`；
  - 直接返回 `{ hash }`（彻底消除 `uuid = "undefined"` 的 Bug）。
- [x] `torrentInfo` 统一按 `hash` 查询。
- [x] 为 `postQbitApi` / `getQbitApi` 的 `axios` 请求统一配置超时（如 `timeout: 10000`）。

---

## 四、仓储层与统一剧集流水线改造

### 4.1 仓储层改造
> 涉及文件：`rssTaskRep.js`、`rssEpisodeRep.js`、`subjectsRep.js`

- [x] `rssTaskRep.js`：
  - 新增 `selectByHash(hash)`、`selectByStatus(status)`、`selectStaleResolvingTasks(beforeTime)`；
  - 新增 CAS 乐观锁抢占 `casUpdateStatusByHash(hash, fromStatus, toStatus)`（`WHERE torrent_hash = ? AND status = ?`，以影响行数 `=== 1` 判断抢占成功）；
  - 更新状态时同步刷新 `update_time` 与可选 `error_message`。
- [x] `rssEpisodeRep.js`：
  - `insertOneFailed` 改为 `INSERT ... ON CONFLICT(rss_task_id, file_name) DO UPDATE`（更新 `status='0'`、`reason`、`error_message`、`update_time`）；
  - 新增 `casUpdateFailedStatus(id, allowedFromStatuses, toStatus)` 防止重试并发重入；
  - 新增忽略接口 `ignoreFailedEpisodeById(id)`（置 `status = '3'`，用于清理 `NCOP`/`PV`/`CM` 等非正片）；
  - 修正 `selectExistsBySubsIdAndEpisode`（仅拦截 `status != EPISODE_STATUS.FAILED`）或提供 `upsertPreparedEpisode` 允许复用失败占位行；
  - `selectFailedCount` 改为 `WHERE status IN ('0', '1')`。
- [x] `subjectsRep.js`：
  - 将联查 `rss_episode_failed` 的条件 `ef.reason != 3` 全部改为按 `ef.status IN ('0', '1')` 过滤。

### 4.2 抽取统一单文件处理流水线 `processSingleEpisodeFile(ctx)`
> 涉及文件：`rssTaskService.js`、`rssEpisodeService.js`

正常入库与失败重试共用同一套顺序，消除两套上传逻辑及“先抽字幕后解析集数”的顺序 Bug：

1. 校验视频扩展名（非视频走外挂字幕或跳过）；
2. **先解析集数**（使用 `__isBlank(episode)` 判定而非 `??=`，规避空字符串陷阱）；
3. **先做集数查重**（仅与 `PREPARED`/`COMPLETE` 冲突，提前拦截，不白跑 MKV 处理）；
4. 若为 MKV 且开启配置：抽取内嵌字幕与字体（此时已持有确定的 `episode`，字幕与视频一致）；
5. 若为 MKV 且开启转封装：转 MP4，更新当前 `fileName` 并删除原 MKV；
6. 写入/覆写 `rss_episode` 为 `PREPARED`；
7. **统一由 `node-server` 调用 `moveRemoteFileToMinio` 上传 MinIO**；
8. 成功 → 置 `rss_episode.status = COMPLETE`；失败 → 置 `rss_episode.status = FAILED` 并抛出带具体 `reason`（`UPLOAD_MINIO_FAILED` 等）与 `error_message` 的结构化错误。

### 4.3 `resolveTaskEpisode` 与 `retryFailedEpisode` 改造
- [x] **`resolveTaskEpisode`**：
  - `for (const fileInfo of files)` 内部为单文件包一层 `try / catch`，单文件异常 `UPSERT` 进 `rss_episode_failed` 后 `continue`，不中断同包后续文件；
  - 循环结束后按结果精确流转任务终态：
    - `failedCount === 0 && successCount > 0` → `COMPLETE` → `deleteTorrent(hash)` 并推送完成通知；
    - `successCount > 0 && failedCount > 0` → `PARTIALLY_COMPLETE`（保留种子/文件，推送告警）；
    - `successCount === 0 && failedCount > 0` → `RESOLVE_FAILED`（保留种子/文件，推送告警）。
- [x] **`retryFailedEpisode`**：
  - 入口 CAS 抢锁 `PENDING -> RETRYING`，并复用 `singleResolveTaskEpisode` 串行队列；
  - 复用 `processSingleEpisodeFile`；
  - 成功：置 `rss_episode_failed.status = RESOLVED`（保留原 `reason`）；若同任务下已无 `PENDING/RETRYING` 记录，自动推进任务为 `COMPLETE`（或保持手动点完成）；
  - 失败：`catch` 中回退 `status = PENDING`、`retry_count + 1`、更新最新 `reason` / `error_message` / `update_time`。
- [x] `rssEpisodeApi.js`：补充忽略失败记录接口（如 `/ignoreFailedEpisode`），调整前端列表按 `status` 展示待处理/已修复/已忽略并透出 `error_message`。

---

## 五、触发机制与 qBittorrent 回调改造

- [x] **新增定时轮询任务 `src/jobs/schedule/anime/torrentSyncSchedule.js`**（主兜底引擎）：
  - Cron 设为每 1~2 分钟执行一次（如 `0 */1 * * * *`），`abortable: true`；
  - 查出数据库全部 `status = DOWNLOADING` 的任务，仅当非空时调一次 `torrentsInfo(hashes)` 批量查 qBittorrent（不碰其他下载任务）；
  - 对 `progress === 1` 的任务执行 `casUpdateStatusByHash(hash, DOWNLOADING, RESOLVING)`，抢占成功后投递至 `singleResolveTaskEpisode` 异步队列；
  - 巡检 `status = RESOLVING` 且 `update_time` 超过 30 分钟的异常卡死任务，推送告警或按策略回退。
- [x] **新增轻量唤醒接口**（`src/api/routes/anime/rss/rssTaskApi.js`）：
  - 新增 `POST /anime/rss/task/notifyComplete`（入参 `{ hash }`），仅做查库 + CAS 抢占 + 投递内部异步队列，**毫秒级返回**，彻底消除同步 HTTP 超时；
  - 原 `/updateTaskStatus`、`/updateEpisodeStatus` 过渡期保留兼容，切换稳定后下线。
- [ ] **精简或停用宿主机回调脚本 `/mnt/data/.deploy/push_to_node.sh`**：
  - 方案 A（最省心）：直接关闭 qBittorrent 外部脚本，纯靠 1 分钟轮询驱动；
  - 方案 B（秒级加速）：将 117 行脚本缩减为极简唤醒（qBittorrent 传入 `%L` 和 `%I`）：

```bash
#!/bin/bash
CATEGORY="$1"
HASH="$2"
[ "$CATEGORY" != "Anime" ] || [ -z "$HASH" ] && exit 0

SCRIPT_DIR=$(cd "$(dirname "$0")"; pwd)
[ -f "$SCRIPT_DIR/.env" ] && set -a && source "$SCRIPT_DIR/.env" && set +a

curl -k -s -m 5 -X POST "${API_HOST}/anime/rss/task/notifyComplete" \
  -H "Content-Type: application/json" \
  -H "secret: ${SECRET_TASK}" \
  -d "{\"hash\": \"${HASH}\"}" > /dev/null 2>&1 || true
```

---

## 六、本地小模型（Qwen2.5-3B）异步兜底接入（分阶段可选）

> 线上 `rss_result` 未命中仅占 `1.61%`、`rss_episode_failed` 触发频次极低，非常适合作为异步兜底补位。

- [x] **配置调整**：
  - `k3s-deployments/node-server/extra-config.yaml`：
    - 补齐 `down-stream.qwen.baseURL: http://qwen-service.llama.svc.cluster.local`；
    - 修正第 8 条正则外层未转义括号：`.*?\[S0?[1-9]E([0-9]{1,4}(\.5)?)(v[0-3])?\].*`；
    - 新增回填任务热更新开关与参数（`schedule.episodeBackfill`、`rss.episodeBackfill.batchSize` / `timeout`）。
  - `resource/application-dev.yaml`：将新增回填任务的 `enable` 默认设为 `false`。
  - `k3s-deployments/llama-qwen/deployment.yaml`：保持 `-c 4096`、`-np 2`、`--sleep-idle-seconds 300` 不变；按节点内存余量可选将 `requests.memory` 从 `1Gi` 调至 `2Gi`。
- [x] **Qwen 调用参数覆盖**（不要直接复用 `QWEN_DEFAULT_CONFIG` 的惩罚项）：
  - `temperature: 0`、`max_tokens: 64`、`repeat_penalty: 1.0`、`frequency_penalty: 0`、`timeout: 30000`；
  - 开启 `llama.cpp` 原生 `response_format`（`json_schema` / GBNF 语法约束），保证 100% 合法 JSON 输出；
  - 后台任务**严格串行（并发 1）**，连续吃满单 slot 前缀缓存（实测首条 ~12s、后续 ~2.4s），留 1 个 slot 给在线翻译/语种检测。
- [x] **两条异步兜底场景**：
  1. **`rss_result` 集数回填任务**（`episodeBackfillSchedule.js`，如每 2~4 小时错峰执行，`abortable: true`）：扫描 `episode = '-'` 且未标记已尝试的记录，白名单校验通过后回填 `episode` 与 `sort` 并触发完结校验；剧场版/无集号记录打“已尝试标记”防止重复唤醒模型。
  2. **`rss_episode_failed` 智能辅助修复**：对 `status = PENDING`、`reason = RESOLVE_FAILED`、`ai_status = 0` 的记录，带上该订阅最近已入库集数作为上下文（避免 `[01_49]` 类双集号歧义）调用 Qwen2.5-3B：
     - 识别为 `NCOP`/`NCED`/`PV`/`CM`/`Menu`：建议标记 `IGNORED`；
     - 识别出合法单集号（过 `^\d{1,4}(\.5)?$` 白名单校验并对齐补零位数）：回填 `ai_episode`（保守模式供前端一键确认重试，稳定后再开放全自动触发 `retryFailedEpisode`）。

---

## 七、建议实施顺序与验证清单

1. **阶段 1（库表与核心状态机）**：落库迁移脚本 → 改造 `rssTaskStatusConst.js` / `rssTaskRep.js` / `rssEpisodeRep.js` / `subjectsRep.js` → 抽取 `processSingleEpisodeFile` 并修复 `retryFailedEpisode` 顺序与重试死锁。
2. **阶段 2（qBit 关联与编排收回）**：改造 `qbitorrentService.js`（InfoHash + 固定 Tag）→ 上线 `torrentSyncSchedule.js` 与 `/notifyComplete` → 精简/停用 `push_to_node.sh` → 验证单集、合集、MKV 抽字幕/转码、上传失败重试、Pod 重启不丢单等全场景。
3. **阶段 3（AI 异步兜底）**：新增 Qwen 集数提取 Prompt 与白名单校验器 → 上线 `rss_result` / `rss_episode_failed` 异步兜底任务（先保守模式写建议字段观察一周准确率，再按需切全自动）。
