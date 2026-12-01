# Media 用户播放历史与云端进度同步 (node-server 实施记录)

> 配套前端设计文档见 `node-media/todo/Todo-PlayHistory.md`。  
> 本方案直接复用既有 Redis 进度存储底座 [progressStore.js](file:///home/coder/workspace/.gitea/node-server/src/modules/progress/progressStore.js)，**无需新建数据库表**，与 `node-anime` 保持同构架构并适配 `node-media` 的**表/里双主题隔离**与**多源分 P（Multi-Source）**场景。

---

## 一、存储模型与核心约束

1. **表/里双主题物理隔离（`platform` 命名空间拆分）**
   - 普通区（Indigo / `inside=0`）：`platform = NEED_AUTH_CLIENT.MEDIA`（即 `'client-media'`）
   - 私密区（Maple / `inside=1`）：`platform = ${NEED_AUTH_CLIENT.MEDIA}:inside`（即 `'client-media:inside'`）
   - **收益**：`ProgressStore` 的 Redis Hash 与 ZSet 时间线按 `platform + userId` 天然物理隔离，分页 `total` 准确、不跨侧泄漏、单删/清空互不影响，且无需改动 `progressStore.js`。

2. **按 `videoId` 聚合 + `extra.sources` 保留各分 P 独立进度**
   - Redis 记录主键使用 `videoId`（单个视频在历史列表中仅占 1 条，切分 P 自动更新置顶，不刷屏）。
   - `video_minio` 与 `videos` 主键均为 `INTEGER PRIMARY KEY AUTOINCREMENT`，已确认删除后 ID 永不复用，可安全作为键。
   - 存储结构示例：
     ```json
     {
       "platform": "client-media",
       "userId": "1",
       "videoId": "1024",
       "currentTime": 120.5,
       "duration": 600,
       "percentage": 0.2008,
       "isFinished": false,
       "updatedAt": 1733025600000,
       "extra": {
         "sourceId": 5002,
         "sources": {
           "5001": { "currentTime": 60, "duration": 300, "updatedAt": 1733025500000 },
           "5002": { "currentTime": 120.5, "duration": 600, "updatedAt": 1733025600000 }
         }
       }
     }
     ```
   - **写入合并与裁剪**：保存进度时先 `HGET` 读取当前 `videoId` 的旧 `extra.sources`，合并更新 `sources[String(sourceId)]`，按 `updatedAt DESC` 最多保留最近 **50** 个分 P 进度，防止超长录播 JSON 膨胀；外层 `currentTime / duration / extra.sourceId` 始终指向最后观看的分 P。
   - **完播处理**：前端播放完毕时上报 `currentTime = duration`（触发 `isFinished = true`），列表展示「已看完」；下次恢复该分 P 时由前端判断 `isFinished`（或 `percentage >= 0.95`）从 `0` 开始重播。

3. **失效视频与失效分 P 兜底**
   - 查询历史列表时，对 SQLite 中已不存在（已删除）的 `videoId`：**自动过滤不返回**，并异步调用 `deleteMediaProgress` 从 Redis 自愈清理；对存在但 `sourceCount <= 0`（暂无可用源）的视频仅过滤不删 Redis；
   - 批量回查 `video_minio` 校验 `extra.sourceId` 对应的源是否有效及最新标题（`sourceTitle` / `sourceValid`），若原分 P 已被删，则自动回退到 `extra.sources` 中仍存在的最近有效分 P（若全失效则进度归零并标记 `sourceValid: false`）。

---

## 二、API 接口契约（[mediaDisplayApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/mediaDisplayApi.js)）

所有接口统一挂在 `/media/display/*` 下，鉴权与隔离全部采用：
`method: POST` + `ignoreSecret: true` + `allowCIDR` + `needAuth`（`needAuthSingleClient.MEDIA`）+ `preCheck: req => checkInsideSecret(req) && ...`。

| 路径 | 请求载荷 | 响应数据 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST /media/display/getUserPlayHistory` | `{ pageNum?: number, pageSize?: number }` | `{ total, pageNum, pageSize, record: MediaPlayHistoryItem[] }` | 分页拉取当前主题下用户的播放历史（按 `updatedAt` 倒序），自动过滤并异步清理已删除视频 |
| `POST /media/display/saveProgress` | `{ videoId: number, sourceId: number, currentTime: number, duration?: number }` | `boolean` | 保存/合并该视频及指定分 P 的播放进度（`videoId`、`sourceId` 必填，`currentTime` 非空） |
| `POST /media/display/getProgress` | `{ videoId: number }` | `MediaProgressPayload \| null` | 获取当前主题下该视频的云端进度（含最后观看 `extra.sourceId` 与各分 P 字典 `extra.sources`） |
| `POST /media/display/delProgress` | `{ videoId: number \| number[] }` | `boolean` | 删除单个或多个视频的播放历史（支持单条或批量） |
| `POST /media/display/clearProgress` | `{}` | `boolean` | 清空当前主题（Indigo 或 Maple）下当前用户的全部播放历史 |

**`MediaPlayHistoryItem` 返回字段结构**：
```json
{
  "id": 1024,
  "videoId": 1024,
  "title": "视频标题",
  "categoryId": 3,
  "category": "record",
  "authorId": 12,
  "author": "UP主名称",
  "cover": "/bilive/...",
  "uploadTime": "2026-11-30T10:00:00.000Z",
  "status": 3,
  "sourceCount": 3,
  "sourceId": 5002,
  "sourceTitle": "P2 标题",
  "sourceValid": true,
  "currentTime": 120.5,
  "duration": 600,
  "percentage": 0.2008,
  "isFinished": false,
  "updatedAt": 1733025600000
}
```

---

## 三、代码改动清单 (Checklist)

- [x] **Repository 层**
  - [x] 修改 `src/modules/media/repository/videosRep.js`：新增 `selectForPlayHistory(videoIds, isInside)`，按 `videoIds` 与 `categories.type` 批量查询视频基础信息、封面 `cover` 以及可用视频源数量 `sourceCount`（`type = 2 AND status = 3`）。
  - [x] 核对 `src/modules/media/repository/videoMinioRep.js`：`selectByMinioIds(ids)` 已完整返回 `id, videoId, type, title, sort, status` 等字段，直接复用。
- [x] **Service 层**
  - [x] 新建 `src/modules/media/service/mediaProgressService.js`：
    - [x] `resolveMediaProgressPlatform(isInside)`（`client-media` / `client-media:inside`）
    - [x] `saveMediaVideoProgress(userInfo, isInside, { videoId, sourceId, currentTime, duration })`（合并更新 `extra.sources`，上限裁剪 50 个分 P）
    - [x] `getMediaVideoProgress(userInfo, isInside, videoId)`
    - [x] `getUserMediaPlayHistory(userInfo, isInside, pageNum, pageSize)`（结合 `videosRep.selectForPlayHistory` 与 `videoMinioRep` 组装历史卡片数据，过滤并异步清理已删除视频，支持失效分 P 自动回退）
    - [x] `deleteMediaVideoProgress(userInfo, isInside, videoId)`
    - [x] `clearMediaVideoProgress(userInfo, isInside)`
- [x] **路由层**
  - [x] 修改 `src/api/routes/media/mediaDisplayApi.js`：新增 `/getUserPlayHistory`、`/saveProgress`、`/getProgress`、`/delProgress`、`/clearProgress` 5 个路由，统一走 `ignoreSecret: true` + `checkInsideSecret(req)` + `needAuth` + `allowCIDR`。
- [x] **校验与测试**
  - [x] 所有新增/修改文件通过 `node --check` 语法检查；
  - [x] 验证表/里隔离（`inside=0` 与 `inside=1` 的保存、查询、单删、清空互不串扰）；
  - [x] 验证多 P 进度合并（先看 P1 60s 再看 P2 120s，外层指向 P2 120s 且 `extra.sources` 同时保留 P1 60s 与 P2 120s）；
  - [x] 验证已删除视频自动过滤与异步清理、已删除分 P 自动回退与全失效标记 `sourceValid: false`。
