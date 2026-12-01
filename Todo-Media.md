# Media 标签治理与孤儿清理 (node-server 实施记录)

> 本文档记录 `node-server` 媒体模块（`media`）在标签治理方面的最终架构决策与实施清单，配套前端记录见 `node-manage/TODO.md`。

---

## 一、架构决策与范围

### 1. 设计取舍
- **`tags` 保持无状态全局词典表定位**：不修改既有 `tags(id, name)` 与 `video_tag_map(video_id, tag_id)` 表结构，不引入独立的 Tag 管理删除接口（避免全局表在表/里双侧隔离下出现盲删与孤儿归属模糊问题）。
- **视频删除回到所见即所得**：前端 `VideoManager` 直接复用现有 `POST /media/display/searchVideos` 原生支持的 `tags: string[]` 多标签 AND 检索，由管理员筛选预览后再批量删除视频。
- **孤儿标签仅由定时任务自动回收**：新增定时任务 `mediaTagClean`，每日低峰期自动清理脏 `video_tag_map` 映射及无任何视频引用的孤儿标签（亦可在 `Schedule Manager` 页面查看状态与手动触发）。

---

## 二、数据库索引升迁

`resource/application-sqlite.yaml` 已声明 `idx_tag_video`，但存量 `db/media.db` 尚未创建。已补充自动化升迁脚本，服务启动时由 `migrationsService` 自动执行，以加速按 `tag_id` 反查与孤儿标签清理：

- [media_index_video_tag_map_tag_id.sort_1.sql](file:///home/coder/workspace/.gitea/node-server/resource/execution/20261201_103500/media_index_video_tag_map_tag_id.sort_1.sql)
  ```sql
  CREATE INDEX IF NOT EXISTS `idx_tag_video` ON video_tag_map (`tag_id`);
  ```

---

## 三、实施清单 (Checklist)

### 1. Repository & Service 层
- [x] [tagsRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/repository/tagsRep.js)：新增 `deleteUnusedTags()`（`DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM video_tag_map vtm WHERE vtm.tag_id = tags.id)`）。
- [x] [mediaVideoService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/service/mediaVideoService.js)：
  - [x] 修复 `removeVideoBatch` 批量删除异常推送：`error?.msg || 'Remove video failed.'`（附带 `Video[${videoId}]` 标识，防止内部运行时错误外泄）。
  - [x] 新增并导出 `cleanUnusedTags()`：依次清理脏 `video_tag_map` 与无引用孤儿标签，记日志并返回 `{ dirtyMappings, unusedTags }`。

### 2. 定时任务与配置
- [x] 新增 [mediaTagCleanSchedule.js](file:///home/coder/workspace/.gitea/node-server/src/jobs/schedule/mediaTagCleanSchedule.js)：注册 `scheduleKey: "mediaTagClean"`（`jobName: "Media Tag Clean"`，`defaultCron: "0 30 3 * * *"`），定时调用 `cleanUnusedTags()`。
- [x] [application-main.yaml](file:///home/coder/workspace/.gitea/node-server/resource/application-main.yaml)：启用 `schedule.mediaTagClean`（每日凌晨 3:30）。
- [x] [application-dev.yaml](file:///home/coder/workspace/.gitea/node-server/resource/application-dev.yaml)：默认关闭 `schedule.mediaTagClean`（与开发环境其余定时任务一致）。

### 3. 路由层
- [x] [tagManageApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/manage/tagManageApi.js)：保持精简，仅保留既有 `POST /media/manage/tag/cleanTagMapping`，不暴露高危 `/tag/delete` 与手动 `/tag/clean` 端点。

### 4. 验证清单
- [x] 全部改动文件通过 `node --check` 语法校验。
- [x] `application-main.yaml` 与 `application-dev.yaml` 通过 YAML 解析校验。
- [x] 在内存 SQLite 库中验证 `idx_tag_video` 索引迁移脚本与 `mediaTagCleanSchedule.jobCallback()`（正确清理脏映射与孤儿标签，保留活跃标签）。

---

## 四、`searchVideos` 查询性能优化

### 1. 复合索引补齐
- [x] [application-sqlite.yaml](file:///home/coder/workspace/.gitea/node-server/resource/application-sqlite.yaml) 与升迁脚本 [media_index_videos_search.sort_1.sql](file:///home/coder/workspace/.gitea/node-server/resource/execution/20261201_115000/media_index_videos_search.sort_1.sql) 新增 `videos` 复合索引：
  - `idx_videos_cat_upload (category_id, upload_time DESC)`
  - `idx_videos_cat_size (category_id, total_size DESC)`
  - `idx_videos_cat_author_upload (category_id, author_id, upload_time DESC)`
  - 并移除已被最左前缀完全覆盖的冗余单列索引 `idx_video_category`

### 2. 查询改写与缺陷修复
- [x] [tagsRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/repository/tagsRep.js)：新增 `selectIdsByNames(names)` 批量解析标签 ID。
- [x] [mediaVideoService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/service/mediaVideoService.js)：
  - `searchVideos` 先去重并批量查 `tagIds`，存在无效标签时直接短路返回 `{ record: [], total: 0 }`；
  - 首页（`pageNum === 1`）且 `record.length < pageSize` 时跳过 `countForSearch`，非首页则通过 `Promise.all` 并行执行列表与计数查询。
- [x] [videosRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/repository/videosRep.js)：
  - `selectForSearch` 与 `countForSearch` 的多标签过滤由 `IN (... GROUP BY HAVING COUNT(DISTINCT))` 改写为逐个 `EXISTS (SELECT 1 FROM video_tag_map ...)`，直接命中主键覆盖索引；
  - `countForSearch` 将 `COUNT(DISTINCT tv.id)` 改为 `COUNT(*)`，消除多余的 `TEMP B-TREE`；
  - 修复 `favorites` 左连接缺少 `tf.user_id = ?` 的问题，命中 `UNIQUE(user_id, target_type, target_id)` 覆盖索引并杜绝多用户收藏重复行。

### 3. 执行计划与功能验证
- [x] 基于 `media.db` 临时副本应用迁移脚本后实测 `EXPLAIN QUERY PLAN`：分类+上传时间、分类+大小、分类+作者、多标签过滤均转为 `CO-ROUTINE keys` + 复合覆盖索引扫描，`favorites` 转为覆盖索引 `SEARCH`；
- [x] 验证了不存在标签短路、重复标签去重、首页不足一页跳过计数、以及多用户收藏隔离无重复行。

---

## 五、用户播放历史与云端进度同步（实施计划）

> 配套前端设计文档见 `node-media/Todo.md`。  
> 本方案直接复用既有 Redis 进度存储底座 [progressStore.js](file:///home/coder/workspace/.gitea/node-server/src/modules/progress/progressStore.js)，**无需新建数据库表**，与 `node-anime` 保持同构架构并适配 `node-media` 的**表/里双主题隔离**与**多源分 P（Multi-Source）**场景。

### 1. 存储模型与核心约束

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
   - 查询历史列表时，对 SQLite 中已不存在（已删除）的 `videoId`：**自动过滤不返回**，并异步调用 `deleteMediaProgress` 从 Redis 自愈清理；
   - 批量回查 `video_minio` 校验 `extra.sourceId` 对应的源是否有效及最新标题（`sourceTitle` / `sourceValid`），若原分 P 已被删，前端播放器自动回退到其余有效分 P。

---

### 2. API 接口契约（[mediaDisplayApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/mediaDisplayApi.js)）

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

### 3. 代码改动清单 (Checklist)

- [x] **Repository 层**
  - [x] 修改 `src/modules/media/repository/videosRep.js`：新增 `selectForPlayHistory(videoIds, isInside)`，按 `videoIds` 与 `categories.type` 批量查询视频基础信息、封面 `cover` 以及可用视频源数量 `sourceCount`（`type = 2 AND status = 3`）。
  - [x] 核对 `src/modules/media/repository/videoMinioRep.js`：`selectByMinioIds(ids)` 已完整返回 `id, videoId, type, title, sort, status` 等字段，直接复用。
- [x] **Service 层**
  - [x] 新建 `src/modules/media/service/mediaProgressService.js`：
    - [x] `resolveMediaProgressPlatform(isInside)`（`client-media` / `client-media:inside`）
    - [x] `saveMediaVideoProgress(userInfo, isInside, { videoId, sourceId, currentTime, duration })`（合并更新 `extra.sources`，上限裁剪 50 个分 P）
    - [x] `getMediaVideoProgress(userInfo, isInside, videoId)`
    - [x] `getUserMediaPlayHistory(userInfo, isInside, pageNum, pageSize)`（结合 `videosRep.selectForPlayHistory` 与 `videoMinioRep` 组装历史卡片数据，过滤并异步清理已删除视频）
    - [x] `deleteMediaVideoProgress(userInfo, isInside, videoId)`
    - [x] `clearMediaVideoProgress(userInfo, isInside)`
- [x] **路由层**
  - [x] 修改 `src/api/routes/media/mediaDisplayApi.js`：新增 `/getUserPlayHistory`、`/saveProgress`、`/getProgress`、`/delProgress`、`/clearProgress` 5 个路由，统一走 `ignoreSecret: true` + `checkInsideSecret(req)` + `needAuth` + `allowCIDR`。
- [x] **校验与测试**
  - [x] 所有新增/修改文件通过 `node --check` 语法检查；
  - [x] 验证表/里隔离（`inside=0` 与 `inside=1` 的保存、查询、单删、清空互不串扰）；
  - [x] 验证多 P 进度合并（先看 P1 60s 再看 P2 120s，外层指向 P2 120s 且 `extra.sources` 同时保留 P1 60s 与 P2 120s）；
  - [x] 验证已删除视频自动过滤与异步清理、已删除分 P 标记 `sourceValid: false`。
