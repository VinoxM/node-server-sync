# Media 模块 Aria2 下载与 MinIO 入库链路优化方案

> 参考同类重构：`todo/Todo-RssDownloadRebuild.md`（RSS 下载与剧集入库重构）

## 背景与现状评估

`media` 模块现有的核心状态机与重试体系（`mediaMinioStateService.js` + `mediaMinioRetryStore.js`）已经具备较高成熟度：
* 已有统一状态迁移入口 `transitionMinioStatus`、基于 Redis 的持久化自动重试（指数退避 + 最大次数/时间窗口双上限）、优雅停机排空 Hook 及启动恢复对账 `recoverMinioIngestRetries`；
* Aria2 原生通过全局唯一 `gid` 关联（`aria2_task.gid` 已有唯一约束），不存在动态 Tag 污染问题。

**因此不需要推倒重来，只需针对当前残留的 5 处结构性短板与代码 Bug 做精准收口：**

1. **外部回调脚本仍承担 MinIO 上传与状态汇报（控制面分裂，且脚本本身存在多处高危 Bug）**：
   - Aria2 完成后由 `/mnt/data/.deploy/aria2_complete.sh` 调 `/media/task/onDownloadComplete`，服务端仅置 `UPLOADING` 并返回 `{ file, link, id }`，让外部脚本自行 `mc mv` 后再调 `/media/task/updateStorageStatus`。
   - **隐蔽 Bug**：`/updateStorageStatus` 调用 `updateMinioStatus` 时传的来源固定为 `MINIO_STATUS_SOURCE.MANUAL`，而被 `AUTO_RETRY_SOURCES` 排除，导致外部脚本上传失败时**完全无法触发已建好的自动重试机制**。
   - **脚本自身 Bug（三份脚本均存在）**：
     - `aria2_start.sh` / `aria2_complete.sh` / `aria2_error.sh` 均使用 `nohup bash -c "... FILE_PATH='$FILE_PATH' ..."`，文件名含单引号 `'` 时直接语法报错并静默丢失；
     - `aria2_complete.sh` 与 `aria2_error.sh` 在 `curl` 后插了 `echo` 导致 `$?` 失效且缺少 `-m` 超时；`aria2_error.sh` 的 `jq -r '.code 2>/dev/null || true'` 语法错误；三份脚本均硬编码接口秘钥且每 GID 生成独立日志无清理。
   - **运行期丢回调无兜底**：`recoverMinioIngestRetries` 仅在启动时执行一次，运行期若漏掉 Aria2 回调，任务会一直滞留到下次重启。
   - **现成能力闲置**：`Aria2Socket` 已实现 WebSocket 断线重连和 `onEvent('onDownloadStart' / 'onDownloadComplete' / 'onDownloadError')` 分发，但全仓尚未注册任何监听。
2. **缺少 CAS 原子保护**：
   - 人工重试 `retryMinio` 未像自动重试 `executeMinioRetry` 一样先 CAS 认领 `FAILED -> PREPARED`，连点或与自动重试并发撞车时可能下发重复的 Aria2 任务；
   - `mediaTaskService.updateTaskStatus` 未校验前置状态，重复回调会反复触发状态迁移与上传。
3. **`aria2Socket.js` 存在 3 处代码缺陷**：
   - `#call` / `#multiCall` 的 `axios.post` 未设 `timeout`，Aria2 卡顿时请求可能长期挂起；
   - `getMultiStatus` 查询字段漏了 `"downloadSpeed"`，导致 `getTaskInfoAndDownloadStatus` 返回的速度字段恒为 `undefined`；
   - `#onError` 调用了无参 `this.close()` 而非 `this.close(this.#client)`，连接未正确清理。
4. **缺少 `status` / `minio_id` 索引**：`video_minio(status)`、`aria2_task(status)`、`aria2_task(minio_id)` 无索引，启动恢复与运行期巡检都会触发全表扫描。
5. **排障信息不足**：`video_minio` 与 `aria2_task` 缺少 `error_message` 与 `update_time`，无法在前端/数据库直接看到失败根因（如 403/404 链接失效、SSH 上传退出码）及卡死时长。

---

## 一、数据库索引与字段补齐

> 涉及配置：`resource/application-sqlite.yaml`（`media` 库）及 `resource/execution/` 新增迁移脚本。

### 1.1 `video_minio`
- [x] 新增字段：`error_message TEXT DEFAULT NULL`、`update_time DATETIME DEFAULT NULL`。
- [x] 新增索引：`CREATE INDEX IF NOT EXISTS idx_video_minio_status ON video_minio(status);`。

### 1.2 `aria2_task`
- [x] 新增字段：`error_message TEXT DEFAULT NULL`、`update_time DATETIME DEFAULT NULL`。
- [x] 新增索引：
  - `CREATE INDEX IF NOT EXISTS idx_aria2_task_status ON aria2_task(status);`
  - `CREATE INDEX IF NOT EXISTS idx_aria2_task_minio_id ON aria2_task(minio_id);`

---

## 二、修复 `aria2Socket.js` 底层缺陷

> 涉及文件：`src/core/instance/aria2Socket.js`

- [x] `#call` 与 `#multiCall` 的 `axios.post` 统一配置超时（如默认 `10000ms`，支持通过 `aria2.rpc.timeout` 覆盖）。
- [x] `getMultiStatus`（[L328](file:///home/coder/workspace/.gitea/node-server/src/core/instance/aria2Socket.js#L328)）查询字段补齐 `"downloadSpeed"`（以及可选 `"errorCode"`, `"errorMessage"` 供对账记录失败原因）：
  `["gid", "status", "totalLength", "completedLength", "downloadSpeed"]`。
- [x] 修复 `#onError`（[L164](file:///home/coder/workspace/.gitea/node-server/src/core/instance/aria2Socket.js#L164)）为 `this.close(this.#client)`，避免异常时泄漏失效连接。
- [x] 检查 `#onMessage` 中的 `aria2.onDownloadStart` / `aria2.onDownloadComplete` / `aria2.onDownloadError` / `aria2.onBtDownloadComplete` 事件分发健壮性（确保单事件异常捕获不击穿 WebSocket 监听循环）。

---

## 三、收回 Aria2 完成后的上传编排权（统一入库流水线）

> 涉及文件：`mediaMinioIoService.js`、`mediaMinioStateService.js`、`mediaTaskService.js`、`aria2TaskRep.js`、`videoMinioRep.js`

### 3.1 仓储层新增 CAS 抢占与状态查询
- [x] `aria2TaskRep.js`：
  - 新增 `casUpdateStatusById(id, fromStatuses, toStatus, errorMessage = null)`（`WHERE id = ? AND status IN (...)`，同步更新 `update_time`）；
  - 新增 `updateStatusAndFilePathById(id, status, filePath, errorMessage = null)`；
  - `updateStatusById` 同步刷新 `update_time` 与 `error_message`。
- [x] `videoMinioRep.js`：
  - `updateStatusById` / `updateStatusByIdAndCurrentStatus` 支持同步写入 `error_message` 与 `update_time`；
  - 新增 `selectStaleByStatuses(statuses, beforeTime)` 供运行期巡检长时间滞留在 `UPLOADING` / `PREPARED` 的僵尸任务。

### 3.2 `mediaMinioIoService.js` 补齐剪切上传能力
- [x] 新增 `moveLocalFileToMinio(filePath, minioLink, opts = {})`（封装 `sshExecutorService.moveRemoteFileToMinio`，用于 Aria2 下载完成后直接剪切本地文件到 MinIO，替代外部脚本里的 `mc mv`；成功返回 `{ ok: true, code: 0 }`，失败返回 `{ ok: false, code }` 便于落库 `error_message`）。
  - *注*：`file:` 协议的本地文件入库继续保留 `copyLocalFileToMinio`（不删除用户原文件），仅 Aria2 临时下载文件走 `moveLocalFileToMinio` + 清理 `.aria2` 残留。

### 3.3 `node-server` 内部接管 Aria2 下载生命周期（继承脚本两项有效经验）
- [x] **可配置并发上传队列（继承 `aria2_complete.sh` 的 5 槽位 `flock` 并发限流经验）**：
  - 在 `node-server` 内部实现可控并发度的上传队列（默认并发 `3`~`5`，通过配置 `media.aria2Upload.concurrency` 支持热更新），在保证批量下载高吞吐的同时保护 `storage` 磁盘与带宽，且避免排队期间外部进程被杀导致状态卡死；
  - 维护 `activeUploadingMinioIds` 活跃集合，供运行期僵尸检测避开正在正常上传的大文件。
- [x] **启动下载延迟回填 `file_path`（继承 `aria2_start.sh` 的 `sleep 2` 握手等待经验）**：
  - 新增 `handleAria2DownloadStart(gid)`：收到 `onDownloadStart` 时，先推进 `aria2_task` 为 `DOWNLOADING`；若此时 `files[0].path` 尚未因 HTTP 302/`Content-Disposition` 握手确定，延迟约 `2s` 补查一次 `aria2Service.getTaskInfo(gid)` 并回填 `file_path`（若仍为空则由下一轮 `downloadSync` 巡检自动补齐）。
- [x] 新增核心处理函数 `handleAria2DownloadComplete(gid)` / `handleAria2DownloadError(gid)`：
  1. **CAS 原子抢占**：通过 `aria2TaskRep.casUpdateStatusById(task.id, [PREPARED, DOWNLOADING], COMPLETE)` 抢占执行权，彻底防 WebSocket 事件、定时轮询、旧回调三方并发撞车；
  2. **拉取文件路径**：从 `aria2Service.getTaskInfo(gid)` 获取真实 `files[0].path`（兜底 `task.filePath`），回填 `aria2_task.file_path`；
  3. **入队由服务端上传 MinIO**：
     - 置 `video_minio` 为 `UPLOADING`（`source: MINIO_STATUS_SOURCE.ARIA2`）；
     - 进入并发上传队列执行 `moveLocalFileToMinio(filePath, minioInfo.link)`；
     - 成功：清理 `${filePath}.aria2`（若有），置 `COMPLETE` → `tryBackfillObjectSize(minioId)` → `updateVideoStatusByVideoMinioStatus(videoId)`；
     - 失败：记录 `error_message`，以 **`source: MINIO_STATUS_SOURCE.INGEST`** 迁移至 `FAILED`，**自动无缝接入现有 Redis 指数退避重试状态机**，并刷新视频状态。
  4. **下载失败处理**：`handleAria2DownloadError(gid)` CAS 抢占置 `aria2_task.status = FAILED`（记录 Aria2 `errorCode`/`errorMessage`），清理残留临时文件，调用 `transitionMinioStatus(minioId, FAILED, { source: MINIO_STATUS_SOURCE.ARIA2 })` 自动触发重试。

### 3.4 修复人工重试 `retryMinio` 并发竞态
- [x] 在 [mediaMinioStateService.js:retryMinio](file:///home/coder/workspace/.gitea/node-server/src/modules/media/service/minio/mediaMinioStateService.js#L606-L617) 中，参照 `executeMinioRetry` 先执行原子认领 `updateStatusByIdAndCurrentStatus(id, PREPARED, FAILED)`，抢占失败直接拒绝（防止前端连点或与自动重试同时创建两份 Aria2 任务）。

---

## 四、事件驱动 + 合并定时轮询双保险

> 涉及文件：`src/application.js`、`src/jobs/schedule/downloadSyncSchedule.js`（合并原 `src/jobs/schedule/anime/torrentSyncSchedule.js`）、`src/api/routes/media/mediaTaskApi.js`、`resource/application-dev.yaml`

- [x] **启用 `Aria2Socket` 实时事件监听**（主实时通道）：
  - 在启动流程 `aria2SocketInitialize()` 之后调用 `registerAria2TaskListeners()`，绑定：
    - `onDownloadStart` → 投递 `handleAria2DownloadStart(gid)`（更新 `DOWNLOADING` 并延迟回填真实 `file_path`）；
    - `onDownloadComplete` / `onBtDownloadComplete` → 投递 `handleAria2DownloadComplete(gid)`；
    - `onDownloadError` → 投递 `handleAria2DownloadError(gid)`。
- [x] **合并下载轮询任务为 `src/jobs/schedule/downloadSyncSchedule.js`**（统一外部下载器兜底引擎，`scheduleKey: "downloadSync"`，分组 `SCHEDULE_GROUP.INTEGRATION`，默认 `0 */1 * * * *`，`abortable: true`）：
  - 移除原独立的 `src/jobs/schedule/anime/torrentSyncSchedule.js`，在统一任务回调内使用 `Promise.allSettled([syncDownloadingTorrents(signal), syncMediaAria2Tasks(signal)])` 并行执行 qBittorrent 与 Aria2 两路巡检，做到**彼此故障与耗时完全隔离**，同时保留两个业务服务模块解耦；
  - 可选支持子开关 `rss.torrentSync.enable` / `media.aria2Sync.enable`（均默认 `true`），便于必要时按下载器粒度单独热关闭；
  - Aria2 巡检逻辑 `syncMediaAria2Tasks(signal)`：
    - 查出 `aria2_task` 中 `status IN (PREPARED, DOWNLOADING)` 的记录（走新建索引，零负担），仅非空时调用一次 `getGidStatusMap(gids)` 批量对账：
      - `status === 'active'` 且 `file_path` 仍为空 → 补查 `getTaskInfo(gid)` 回填 `file_path` 并同步 `DOWNLOADING`；
      - `status === 'complete'` → 触发 `handleAria2DownloadComplete(gid)`（CAS 幂等）；
      - `status === 'error'` 或 `status === null`（GID 消失）→ 触发 `handleAria2DownloadError(gid)`；
    - 顺带巡检 `video_minio` 中滞留在 `UPLOADING` 超过阈值且不在内存活跃上传集合 `activeUploadingMinioIds` 中的僵尸记录，置回 `FAILED`（`source: RECOVERY`）触发恢复。
  - 在 `resource/application-dev.yaml` 中将 `schedule.torrentSync` 替换为 `schedule.downloadSync: { enable: false }`；在 `k3s-deployments/node-server/extra-config.yaml` 中按需补充 `media.aria2Upload.concurrency`、`media.aria2Sync.staleUploadingMinutes` 等热更新参数。
- [x] **兼容并逐步退役三份外部回调脚本**（`src/api/routes/media/mediaTaskApi.js` + `storage` 宿主机 `aria2.conf`）：
  - `/onDownloadStart`、`/onDownloadComplete` 改为轻量唤醒入口（校验 + CAS 入队立即返回，不再要求外部脚本上传）；
  - `/updateStorageStatus` 保留用于人工管理操作；
  - 线上验证稳定后，在 `aria2.conf` 中移除 `on-download-start`（`aria2_start.sh`）、`on-download-complete`（`aria2_complete.sh`）与 `on-download-error`（`aria2_error.sh`）三项外部钩子并归档清理宿主机脚本与日志。

---

## 五、建议实施顺序与验证清单

1. **阶段 1（底层修复与索引）**：补 SQL 迁移脚本与 `application-sqlite.yaml` → 修复 `aria2Socket.js` 3 处 Bug → 补齐 `retryMinio` CAS 认领。
2. **阶段 2（收回编排权 + 双保险接入）**：新增 `moveLocalFileToMinio` 与 `handleAria2DownloadStart/Complete/Error` → 挂载 `Aria2Socket.onEvent` 监听 → 合并原 `torrentSyncSchedule.js` 升级为 `downloadSyncSchedule.js` 统一对账 → 简化 `/onDownloadComplete` 回调。
3. **阶段 3（联调验证与脚本清理）**：
   - [ ] 实测大文件（>1MB）走 Aria2 下载完成后，不依赖外部脚本由 WebSocket 事件自动完成剪切上传、对象大小回填与视频状态流转至 `COMPLETE`；
   - [ ] 模拟 WebSocket 断线期间下载完成，验证 1 分钟轮询兜底能正常接管入库；
   - [ ] 模拟 SSH 上传 MinIO 失败，验证以 `source: INGEST` 正确触发现有 Redis 指数退避自动重试并记录 `error_message`；
   - [ ] 模拟连点 `retryMinio`，验证 CAS 拦住重复下发；
   - [ ] 实测连续完成超过并发上限（如 6+ 个）的大文件下载，验证内部并发上传队列按 `media.aria2Upload.concurrency` 限流平稳执行；
   - [ ] 验证通过后在 `storage` 宿主机 `aria2.conf` 中移除 `aria2_start.sh`、`aria2_complete.sh`、`aria2_error.sh` 三项外部钩子配置。
