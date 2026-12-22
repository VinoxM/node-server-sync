# qBittorrent 任务可靠性加固与失败重试方案

> 关联文档：
> - 历史改造留档：`todo/Todo-RssDownloadRebuild.md`
> - 前端联调文档：`node-manage/todo/Todo-QbitTaskReliabilityAndRetry.md`（已落地，待线上联调）、`node-anime/todo/Todo-RssTaskRetry.md`（可选）

## 一、背景与根因总结

当前番剧 RSS 种子下载链路存在以下问题：

1. **失败错误信息入库为 `[object Object]`**
   - [src/support.js](file:///home/coder/workspace/.gitea/node-server/src/support.js#L68-L70) 中的 `__throwMessage` 抛出纯对象 `{ msg, code, status }`（无 `message` 属性）。
   - [rssTaskService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssTaskService.js#L106) 等多处 `catch` 仅读取 `e?.message ?? String(e)`，导致普通对象回退 `String(e)` 落库为 `"[object Object]"`。
   - [qbitorrentService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/download/qbitorrentService.js#L172-L175) 在 qBittorrent 返回非 `'Ok.'` 时仅抛出笼统文案 `'add qbitorrent task failed.'`，丢失了服务端实际响应内容。

2. **qBittorrent 10s 超时引发“客户端失败、服务端成功”的孤儿任务死锁**
   - `axios` 请求超时时间默认 `10000`ms（10s），未显式配置 `proxy: false`（存在被环境变量代理误拦截的风险），`postQbitApi` 使用 `form-data` 流但未附带 `Content-Length`（走 chunked 编码），且 `qbit.rpc.timeout` 尚未注册到配置 Schema。
   - 当 `/api/v2/torrents/add` 请求已被 qBittorrent 接收并开始执行，但响应耗时超过 10s 时：`axios` 主动断开连接抛超时，qBittorrent 仍继续下载直至 100% 完成；而 `node-server` 将任务落库为 `status = '0'` (`FAILED`)、`torrent_hash = NULL`。
   - 后续定时轮询（仅扫 `DOWNLOADING`）与 `/notifyComplete` 回调（按 `torrent_hash` 查询）均无法匹配该记录；同时 `rss_torrent_task` 存在 `UNIQUE (rss_result_id)` 唯一约束且前端对 `FAILED` / `RESOLVE_FAILED` 缺乏有效重试入口，形成死锁。

3. **添加失败无告警通知、`RESOLVE_FAILED` 无任务级重试入口，且外层列表无失败任务角标**
   - `addRssTask` 仅在成功（`DOWNLOADING`）时推送通知，失败时静默落库。
   - 若任务在下载完成后的 `resolveTaskEpisode` 初始查 qBit 阶段（`torrentInfo` / `torrentFiles`）发生超时，会被标为 `RESOLVE_FAILED` (`'3'`) 且尚未写入任何 `rss_episode_failed` 记录，既无法走单集重试，又可能因种子处于活跃做种态在删除/完成时被 `Task state not stopped.` 拦截。
   - **外层页面无感知的直接原因**：
     - 番剧列表与详情聚合查询（[subjectsRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/repository/subjectsRep.js#L422-L473) 的 `selectAllBySeasonAndName` / `selectOneByIdAndSeason`）虽然已经 `LEFT JOIN rss_torrent_task rtt`，但只统计了 `taskCount`、`episodeCount`、`failedEpisode` 和 `failedSubtitle`，**没有统计 `failedTask`**；
     - 全局异常概览接口 `GET /anime/rss/getCardFailedViews`（[rssService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rssService.js#L14-L21)）只返回了 `episodeFailedCount` 和 `subtitleFailedCount`，**缺少 `taskFailedCount`**。
     - 因此只要失败停留在 `rss_torrent_task` 层面（还没写入 `rss_episode_failed`），外层列表和总览卡片完全不会亮起任何异常提示，只能点进具体番剧的任务 Tab 才看得到。

---

## 二、设计目标与约束

1. **保持 `qbit.rpc.timeout` 默认值为 `10000`ms（10 秒）不变**，补全配置 Schema 以支持按需热调。
2. **不涉及数据库表结构（DDL）变更**：复用现有 `rss_torrent_task` 字段（`torrent_hash`、`status`、`error_message`、`create_time`、`update_time`）。
3. **兼顾未来预防与存量恢复**：
   - 新任务在加种前先查重接管、加种超时后自动反查核验；
   - 存量历史 `FAILED` / `RESOLVE_FAILED` 记录既可通过新接口 `POST /anime/rss/task/retryTask` 一键接管解析入库，也可通过“删后重加”或重调 `addTask` 原地覆盖接管，无需手动改库或重新下载。
4. **遵循工程与安全规范**：
   - 通知遵循领域收敛原则（主事件 `NOTIFICATION_EVENT.ANIME_RSS_TASK` + `extra.action = 'add-failed'`）；
   - 不向前端响应透传原始 JS 运行时 `Error.message`，业务错误统一经 `__throwMessage` 返回安全文案。

---

## 三、详细改造设计

### 3.1 错误信息提取与 qBittorrent 报错细化

- **新增通用错误提取工具**（放在 `rssTaskService.js` 内或复用/封装为轻量工具函数）：
  - 提取优先级：`err?.msg`（非空字符串）→ `err?.message`（非空字符串）→ `JSON.stringify(err)`（失败时回退 `String(err)`），避免任何纯对象退化为 `[object Object]`。
- **覆盖位置**：
  - [rssTaskService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssTaskService.js#L106)：`addRssTask` 失败入库 `error_message`
  - [rssTaskService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssTaskService.js#L278)：`runResolveTaskWithGuard` 失败入库 `error_message`
  - [rssTaskService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssTaskService.js#L411)：`resolveTaskEpisode` 单文件失败入库 `error_message`
  - [rssEpisodeService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssEpisodeService.js#L443)：`retryFailedEpisode` 失败入库 `error_message`
- **细化 `addTorrent` 非 `'Ok.'` 响应文案**：
  - [qbitorrentService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/download/qbitorrentService.js#L172-L175) 中，若 `addResponse !== 'Ok.'`，提取精简后的响应摘要（截断至 120 字符），抛出如 `add qbitorrent task failed (response: Fails.)`（空响应则注明 `empty`）。

### 3.2 qBittorrent 客户端加固与配置 Schema 补全

- **[storageSchema.js](file:///home/coder/workspace/.gitea/node-server/src/common/config/schemas/storageSchema.js#L146-L176)**：
  - 新增 `qbit.rpc.timeout` 配置项（与 `aria2.rpc.timeout` 对齐）：
    ```js
    'qbit.rpc.timeout': {
        schema: z.number().int().positive().default(10000),
        typeLabel: 'number<ms>',
        description: 'qBittorrent WebUI RPC 请求超时时间（毫秒）',
        hotReload: true
    }
    ```
- **[qbitorrentService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/download/qbitorrentService.js#L122-L146)**：
  - `getQbitApi` 与 `postQbitApi` 均显式传入 `proxy: false`，彻底隔绝环境变量 `HTTP_PROXY` / `http_proxy` 对局域网 qBit 请求的干扰。
  - 区分 POST 编码方式：
    - `/api/v2/torrents/add` 使用 `multipart/form-data`，并通过 `form.getLengthSync()` 显式附加 `'Content-Length'` 头（所有字段均为文本字符串，同步获取长度安全可靠），消除 chunked 传输在反代/网关处的挂起隐患；
    - `/api/v2/torrents/delete`、`/stop`、`/start` 等普通表单控制接口改用 `URLSearchParams`（`application/x-www-form-urlencoded`），原生携带准确 `Content-Length` 且更轻量。
  - 新增 `isQbitTimeoutError(err)` 辅助判断函数（识别 `err?.code === 'ECONNABORTED'`、`err?.code === 'ETIMEDOUT'` 或超时消息），供上层超时反查复用。

### 3.3 `rssTaskStatusConst.js` / `rssTaskRep.js` / `subjectsRep.js` / `rssService.js` 仓储与聚合统计补充

- **[rssTaskStatusConst.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/constants/rssTaskStatusConst.js)**：
  - 新增异常任务状态集合常量 `FAILED_TASK_STATUS = [TASK_STATUS.FAILED, TASK_STATUS.RESOLVE_FAILED]`（对齐 `UNRESOLVED_FAILED_EPISODE_STATUS`，统一管理外层异常角标统计口径）。
- **[rssTaskRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/repository/rss/rssTaskRep.js)**：
  - 新增 `selectByResultId(rssResultId)`：返回完整的 `BASE_TASK_SELECT` 任务记录（`selectExistsByResultId` 保留不动，保持兼容）。
  - 新增 `selectFailedCount()`：统计 `SELECT COUNT(*) AS count FROM rss_torrent_task WHERE status IN (?, ?)`（使用 `FAILED_TASK_STATUS`，命中现有索引 `idx_rss_tt_status`）。
  - 新增 `updateTaskOnRetry(id, { hash, uuid, status, errorMessage })`（支持可选 `expectedStatuses` CAS 保护，防止并发重入）：更新 `torrent_hash`、`torrent_uuid`、`status`、`error_message`、`update_time`，并调用 `invalidateTaskCacheById(id)`（及 `invalidateTaskCacheByHash`）失效 LRU 缓存。
- **[subjectsRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/repository/subjectsRep.js#L422-L473)**：
  - `selectAllBySeasonAndName` 与 `selectOneByIdAndSeason` 中利用已有的 `LEFT JOIN rss_torrent_task rtt`，零额外 JOIN 增加聚合列：
    ```sql
    COUNT(DISTINCT CASE WHEN rtt.status IN ('0', '3') THEN rtt.id END) AS failedTask,
    ```
    （动态由 `FAILED_TASK_STATUS` 拼接），与 `failedEpisode`、`failedSubtitle` 并列经 `handleSubjectViewForEdit` 自动透传至番剧列表卡片。
- **[rssService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rssService.js#L14-L21)**（`GET /anime/rss/getCardFailedViews`）：
  - `getRssCardFailedViews()` 同步查询 `rssTaskRep.selectFailedCount()`，返回值向后兼容扩展为：
    ```json
    {
      "episodeFailedCount": 0,
      "subtitleFailedCount": 0,
      "taskFailedCount": 1
    }
    ```

### 3.4 `addRssTask` 防孤儿接管与 `FAILED` 原地重试

- **抽取统一底层接管逻辑 `ensureTorrentInQbit(torrent, logLabel)`**（在 `rssTaskService.js` 内复用）：
  1. 使用 `extractInfoHash(torrent)` 提前提取标准化小写 40 位 `extractedHash`。
  2. **前置查重接管**：若 `extractedHash` 非空，先调 `torrentInfo(extractedHash)` 查询 qBit（若查询自身异常仅记 `warn` 不阻断后续加种）：
     - 若查到 `existingInfo`：跳过 `addTorrent`，直接返回 `{ hash: normalizedHash, info: existingInfo, alreadyExists: true }`。
  3. **正常加种**：调用 `addTorrent(torrent)`，成功返回 `{ hash: res.hash ?? extractedHash, info: null, alreadyExists: false }`。
  4. **超时后反查核验**：若 `addTorrent` 抛异常且 `isQbitTimeoutError(e)` 为真、且 `extractedHash` 非空：
     - 立即补查一次 `torrentInfo(extractedHash)`（容错 `catch`）；
     - 若命中 `recoveredInfo`：记录 `warn/info` 日志（`Timeout recovered via torrentInfo`），返回 `{ hash: normalizedHash, info: recoveredInfo, alreadyExists: true, recoveredFromTimeout: true }`；
     - 否则继续将原异常抛出给上层落库 `FAILED`。

- **改造 `addRssTask(rssTask)`**：
  1. 查 `existing = await rssTaskRep.selectByResultId(resultId)`：
     - 存在且 `existing.status !== TASK_STATUS.FAILED`：记录日志并返回 `null`（防重复添加）；
     - 存在且 `existing.status === TASK_STATUS.FAILED`：允许**原地重试**，复用该 `existing.id` 执行更新（避免触发 `UNIQUE (rss_result_id)` 冲突）；
     - 不存在：走新建流程。
  2. 调用 `ensureTorrentInQbit(torrent, ...)`：
     - **成功 / 接管**：
       - 落库（或更新原 `FAILED` 记录）为 `status = TASK_STATUS.DOWNLOADING`、`torrent_hash = hash`、`torrent_uuid = null`、`error_message = null`；
       - **若 `info?.progress === 1`**（qBit 中已完成 100%）：立即执行 `casUpdateStatusById(taskId, TASK_STATUS.DOWNLOADING, TASK_STATUS.RESOLVING, null)`，抢占成功后立刻调用 `enqueueResolveTask(...)` 触发解析上传入库，并返回 `{ id: taskId, status: TASK_STATUS.RESOLVING, hash }`；
       - **若尚未完成**：保持 `DOWNLOADING`，并推送 `'added'` 通知，返回 `{ id: taskId, status: TASK_STATUS.DOWNLOADING, hash }`。
     - **仍失败**：
       - 提取安全完整错误文本 `errorMessage = extractErrorMessage(e)`；
       - 落库（或更新原记录）为 `status = TASK_STATUS.FAILED`、`torrent_hash = null`、`error_message`；
       - 推送失败告警通知（见 3.6）；
       - 返回 `{ id: taskId, status: TASK_STATUS.FAILED, hash: null }`（保持 `addRssTask` 不向上抛异常，不中断 `addRssTasksFromFavorites` 批量循环）。
- **`deleteTask` 对 `FAILED` 状态的安全保护**：
  - 在 `deleteTask` 中，仅对 `task.status !== TASK_STATUS.FAILED` 调用 `removeCompleteTask(task)`，彻底确保删除失败记录不会误删 qBit 中的已有种子与文件。

### 3.5 新增任务级重试接口 `POST /anime/rss/task/retryTask`

- **路由契约**（[rssTaskApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/anime/rss/rssTaskApi.js)）：
  - 路径：`POST /anime/rss/task/retryTask`
  - 鉴权：沿用模块默认 `authManage(PERMISSION.ANIME_MANAGE)`（与 `/deleteTask`、`/pauseTask`、`/resumeTask`、`/completeTask` 保持一致）
  - 入参：`{ taskId: number }`（`checkBodyKeyNotBlank(req, 'taskId')`）
  - 成功响应：
    ```json
    {
      "id": 123,
      "status": "1 | 2",
      "hash": "40位小写InfoHash",
      "action": "added | attached | resolve-enqueued | requeued-downloading"
    }
    ```
  - 失败响应：通过 `__throwMessage` 返回安全业务提示（不透传原始 JS 运行时 `Error.message`），同时将最新可读错误原因写入 `rss_torrent_task.error_message` 供排障。

- **业务流转（`retryTask(taskId)`）**：
  - 使用进程内 `retryingTaskIds = new Set()` 防止同一任务并发点击重入（并发中返回 `'Task is already retrying.'`）。
  - 查 `task = await rssTaskRep.selectById(taskId)`，不存在报 `'Task not found.'`；仅允许 `canRetryStatus = [TASK_STATUS.FAILED, TASK_STATUS.RESOLVE_FAILED]`，否则报 `'Cannot retry task.'`。
  - **分支 A：`task.status === TASK_STATUS.FAILED` (`'0'`)**
    1. 按 `(task.rssResultId, task.rssSubsId)` 查 `rss_result` 并用 `concatTracker` 还原完整磁力链；不存在报 `'Invalid rss result.'`。
    2. 调用 `ensureTorrentInQbit(torrent, ...)`：
       - 成功/接管：CAS 更新原记录（限定原状态 `FAILED`）为 `DOWNLOADING` + `hash` + `error_message = null`；若 `info?.progress === 1`，立刻 CAS `DOWNLOADING -> RESOLVING` 并投递 `enqueueResolveTask(...)`，返回 `action: 'resolve-enqueued'`；否则返回 `action: alreadyExists ? 'attached' : 'added'`（新添加时推送 `'added'` 通知）。
       - 失败：更新原记录 `error_message = extractErrorMessage(e)` 并推送 `'add-failed'` 告警；随后对外抛出安全提示（超时报 `'qBittorrent request timeout, please retry later.'`，业务 `__throwMessage` 透传其 `msg`，其余统一兜底 `'Retry torrent task failed.'`）。
  - **分支 B：`task.status === TASK_STATUS.RESOLVE_FAILED` (`'3'`)**
    1. 确定查询标识：优先 `task.hash || task.uuid`；若都为空，尝试从 `rss_result` 提取 `hash`；仍为空则报 `'Invalid task hash.'`。
    2. 调用 `torrentInfo(identifier)`（超时/网络异常时写入 `error_message` 并抛安全提示）：
       - 查不到 `info`：更新 `error_message = 'Torrent info not found in qBittorrent.'` 并报 `'Torrent info not found in qBittorrent.'`；
       - `info.progress < 1`：CAS `RESOLVE_FAILED -> DOWNLOADING`（同步回填小写 `hash`、清 `error_message`），返回 `action: 'requeued-downloading'`；
       - `info.progress === 1`：回填小写 `hash`（如缺），CAS `RESOLVE_FAILED -> RESOLVING`（清 `error_message`），抢占成功后立即调用 `enqueueResolveTask(...)`，返回 `action: 'resolve-enqueued'`。

### 3.6 领域通知元数据同步

- **[notificationConst.js](file:///home/coder/workspace/.gitea/node-server/src/modules/notification/constants/notificationConst.js#L112-L117)**：
  - 在 `NOTIFICATION_EVENT_META` 的 `ANIME_RSS_TASK.actions` 中新增 `'add-failed'`，描述补充“添加失败”。
- **[rssTaskService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssTaskService.js)**：
  - `addRssTask` / `retryTask(FAILED)` 最终落为 `FAILED` 时推送：
    - `event`: `NOTIFICATION_EVENT.ANIME_RSS_TASK`
    - `title`: `'番剧种子任务添加失败'`
    - `message`: 包含番剧/资源标题及 `sanitizeAlertSummary(errorMessage, 160)`
    - `extra`: `{ action: 'add-failed', level: NOTIFICATION_LEVEL.ERROR, stage: 'add', errorCode: isTimeout ? 'QBIT_TIMEOUT' : 'QBIT_ADD_FAILED', taskId, rssSubsId, resultId, title, errorSummary }`

---

## 四、前端兄弟仓库联调契约

> 后端改动向后兼容；以下前端改动可随后在对应仓库实施，不阻塞后端先上线。

1. **`node-manage`（管理端任务列表与外层异常提示）**
   - **首页/异常概览卡片**（`GET /anime/rss/getCardFailedViews`）：接入新增的 `taskFailedCount` 字段，汇总或独立展示失败任务计数。
   - **番剧列表卡片**（`searchSubjects` / `getSubjectForEditView`）：读取新增的 `failedTask` 字段，与 `failedEpisode`、`failedSubtitle` 一并展示外层异常角标（及异常筛选条件，若存在），无需点进详情即可一眼察觉失败任务。
   - **番剧详情 → 任务列表**：对 `status === '0'`（`FAILED`）和 `status === '3'`（`RESOLVE_FAILED`）的任务行：
     - 放开 **「重试」** 按钮：调用 `POST /anime/rss/task/retryTask`（`{ taskId }`），不再依赖 `/taskInfo` 是否返回实时 `state`；
     - 放开 **「删除」** 按钮（对 `FAILED` 可直接删库记录）；
     - 展示 `error_message`（后端已保证为可读原因，不再出现 `[object Object]`）。
   - **通知中心**（如按 action 映射图标/文案）：补充 `anime-rss-task` 的 `add-failed` 动作展示。
2. **`node-anime`（追番客户端，可选）**
   - 对 `taskStatus === '0'`（`FAILED`）的抓取条目，允许用户再次点击“添加下载”按钮，后端 `addRssTask` 将自动原地重试并接管 qBit 中已有种子。

---

## 五、实施与验证 Checklist

### 后端改造（`node-server`）
- [x] `src/common/config/schemas/storageSchema.js`：补全 `qbit.rpc.timeout`（默认 `10000`ms，`hotReload: true`）。
- [x] `src/modules/download/qbitorrentService.js`：显式 `proxy: false`、`Content-Length` / `URLSearchParams` 处理、细化非 `'Ok.'` 错误文案、导出 `isQbitTimeoutError`。
- [x] `src/modules/notification/constants/notificationConst.js`：为 `ANIME_RSS_TASK` 补充 `'add-failed'` action 元数据。
- [x] `src/modules/anime/constants/rssTaskStatusConst.js`：新增 `FAILED_TASK_STATUS` 常量（`[FAILED, RESOLVE_FAILED]`）。
- [x] `src/modules/anime/repository/rss/rssTaskRep.js`：新增 `selectByResultId`、`selectFailedCount` 与带 CAS/缓存失效的 `updateTaskOnRetry`。
- [x] `src/modules/anime/repository/subjectsRep.js`：`selectAllBySeasonAndName` 与 `selectOneByIdAndSeason` 补充 `failedTask` 统计列。
- [x] `src/modules/anime/service/rssService.js`：`getRssCardFailedViews` 补充返回 `taskFailedCount`。
- [x] `src/modules/anime/service/rss/rssTaskService.js`：
  - [x] 修复错误提取（`e?.msg ?? e?.message ?? ...`）消除 `[object Object]`；
  - [x] 实现 `ensureTorrentInQbit`（前置 `torrentInfo` 接管 + 超时后反查恢复）；
  - [x] 改造 `addRssTask`（支持接管已完成任务直接入队解析、`FAILED` 原地重试、失败推送 `add-failed` 通知）；
  - [x] 新增 `retryTask(taskId)`（覆盖 `FAILED` 与 `RESOLVE_FAILED`，带防重入锁与 CAS）；
  - [x] `deleteTask` 对 `FAILED` 状态跳过 `removeCompleteTask`。
- [x] `src/modules/anime/service/rss/rssEpisodeService.js`：同步修复 `retryFailedEpisode` 的 `err?.msg ?? err?.message` 提取。
- [x] `src/api/routes/anime/rss/rssTaskApi.js`：注册 `POST /anime/rss/task/retryTask`。

### 自动化验证（隔离环境）
- [x] 对全部 10 个修改文件运行 `node --check` 语法校验全部通过。
- [x] 隔离单测（本地 mock qBittorrent + `@libsql/client` 内存 SQLite）验证 12 项核心场景全部通过：
  - [x] `__throwMessage` 抛出 `{ msg }` 时，入库 `error_message` 为真实文案（如 `add qbitorrent task failed (response: Fails.).`）而非 `[object Object]`，且持久化 `add-failed` 告警通知；
  - [x] qBit 已存在且 `progress === 1` 时，`addRssTask` / `retryTask` 跳过加种并直接进入 `RESOLVING` 触发解析完成；
  - [x] qBit 已存在且 `progress < 1` 时，直接落库为 `DOWNLOADING` 并回填 `hash`；
  - [x] `addTorrent` 触发超时但 `torrentInfo(hash)` 反查命中时，自动恢复接管为 `DOWNLOADING` 而非落为 `FAILED`；
  - [x] `FAILED` 任务原地重试（`addRssTask` 与 `retryTask`）及 `RESOLVE_FAILED` 任务重触发解析/回退下载中；
  - [x] `deleteTask` 删除 `FAILED` 记录时不触发 `deleteTorrent`；`deleteTorrent` 走 `application/x-www-form-urlencoded`、`addTorrent` 走带 `Content-Length` 的 `multipart/form-data` 且 `proxy: false` 绕过 `HTTP_PROXY`；
  - [x] `storageSchema` 配置校验 `qbit.rpc.timeout` 默认值 `10000` 及合法性生效；
  - [x] 隔离 SQLite 内存库验证 `subjectsRep` 的 `failedTask` 与 `rssTaskRep.selectFailedCount` / `getRssCardFailedViews` 的 `taskFailedCount` 统计准确，`EXPLAIN QUERY PLAN` 命中 `COVERING INDEX idx_rss_tt_status (status=?)`。

### 联调待验证（需前端/线上环境配合）
- [ ] 线上对当前已存在的超时失败记录执行删除重加或调用 `/anime/rss/task/retryTask`，验证自动接管已完成种子并入库 MinIO。
- [ ] `node-manage` 首页异常概览（`taskFailedCount`）、番剧列表外层角标（`failedTask`）及任务列表 `/anime/rss/task/retryTask` 按钮联调。
- [ ] `node-anime` 对 `taskStatus === '0'` 允许重新触发添加联调（可选）。
