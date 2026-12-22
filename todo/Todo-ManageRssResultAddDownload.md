# 管理端 RSS 订阅结果支持添加下载 (`node-server`)

> 关联前端设计文档：`node-manage/todo/Todo-ManageRssResultAddDownload.md`
> 关联前置改造留档：`todo/Todo-QbitTaskReliabilityAndRetry.md`

## 一、背景与目标

当前在 `node-manage` 的番剧订阅管理页（`SubjectSubscribe.vue` →「当前结果」Tab）中，管理员可以查看、编辑、锁定、删除以及从测试结果手动补录 RSS 抓取条目，但无法直接触发下载，必须切换至 `node-anime` 客户端操作。

本改造在后端补齐两项轻量能力，使 `node-manage` 具备在「当前结果」列表中直接添加下载及查看关联任务状态的完整闭环，同时保持对 `node-anime` 完全向后兼容、不涉及任何数据库 DDL 变更。

---

## 二、接口与业务逻辑改造

### 2.1 放开 `POST /anime/rss/task/addTask` 给管理端
- **涉及文件**：[src/api/routes/anime/rss/rssTaskApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/anime/rss/rssTaskApi.js#L18-L48)
- **改动**：
  - 将文件中既有的双端共享鉴权策略 `needTaskInfoAuth` 重命名/复用于 `/addTask` 与 `/taskInfo`（如 `needAnimeOrManageAuth`）：
    - `NEED_AUTH_CLIENT.ANIME`：普通登录用户可调用（保持现状不变）；
    - `NEED_AUTH_CLIENT.MANAGE`：须具备 `PERMISSION.ANIME_MANAGE` 权限。
  - 其余参数校验（`rssSubsId`、`rssResultId`）及处理函数 `addRssTaskFromWebhook` 保持不变，直接复用前期已落地的“前置查 qBit 接管 + 超时反查恢复 + `FAILED` 原地重试”逻辑。

### 2.2 `POST /anime/rss/result/getResults` 关联返回任务状态
- **涉及文件**：[src/modules/anime/service/rss/rssResultService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/anime/service/rss/rssResultService.js#L49-L58)
- **改动**：
  - 在 `getResultsBySubsId(subsId)` 中引入 `rssTaskRep`，并行拉取 `rssResultRep.selectRssResultsByPid(subsId)` 与 `rssTaskRep.selectBySubsId(subsId)`（命中现有 `idx_rss_tt_subs_id` 索引）；
  - 按 `rssResultId` 构建查找 `Map`，为存在关联任务的抓取条目附加字段：
    - `taskId`: `number`（关联任务主键 ID）
    - `taskStatus`: `string`（`TASK_STATUS` 枚举值：`'0'`~`'6'`）
  - 与 `animeService.js` 中 `getRssResultsByRssSubscribeId` 返回字段名保持完全一致，无关联任务的条目不额外注入冗余字段，向后兼容。

---

## 三、接口契约

### 1. `POST /anime/rss/result/getResults`（向后兼容扩展）
- **入参**：`{ subsId: number }`
- **出参条目新增可选字段**：
  ```json
  {
    "id": 101,
    "pid": 10,
    "title": "[Sub] Example - 01",
    "torrent": "magnet:?xt=urn:btih:...",
    "episode": "01",
    "pubDate": "2026-10-02 12:00:00",
    "hide": 0,
    "sort": 1,
    "taskId": 88,
    "taskStatus": "1"
  }
  ```

### 2. `POST /anime/rss/task/addTask`（鉴权扩展）
- **鉴权**：`ANIME` 客户端普通登录用户 **或** `MANAGE` 客户端具备 `ANIME_MANAGE` 权限
- **入参**：`{ rssSubsId: number, rssResultId: number }`
- **出参**：
  ```json
  {
    "id": 88,
    "status": "0 | 1 | 2",
    "hash": "40位小写InfoHash或null"
  }
  ```
  - `status === '2'`（`RESOLVING`）：qBit 中已下载完成，已直接接管并触发解析入库；
  - `status === '1'`（`DOWNLOADING`）：已提交下载或接管进行中的 qBit 任务；
  - `status === '0'`（`FAILED`）：添加失败并落库错误详情（前端应提示错误而非按成功处理）。

---

## 四、实施与验证 Checklist

### 后端改造（`node-server`）
- [x] `src/api/routes/anime/rss/rssTaskApi.js`：`/addTask` 改用双端共享鉴权策略（`ANIME` 普通登录 / `MANAGE` 需 `ANIME_MANAGE`）。
- [x] `src/modules/anime/service/rss/rssResultService.js`：`getResultsBySubsId` 关联查询 `rssTaskRep.selectBySubsId` 并回填 `taskId` / `taskStatus`。

### 自动化验证
- [x] 对修改文件运行 `node --check` 语法校验通过。
- [x] 隔离环境验证：
  - [x] `/addTask` 路由鉴权策略放行带 `ANIME_MANAGE` 的 `MANAGE` 端、拒绝无该权限的 `MANAGE` 端、继续放行普通 `ANIME` 端；
  - [x] `getResultsBySubsId` 正确为有关联任务的条目返回 `taskId` / `taskStatus`，无任务条目不污染字段。

### 联调待验证
- [ ] 与 `node-manage` 联调：在「当前结果」列表点击下载/重试下载、锁定条目禁用校验、状态徽标实时更新及外层番剧角标同步刷新。
