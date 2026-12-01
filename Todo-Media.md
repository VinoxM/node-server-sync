# Media 标签管理功能扩展 (node-server 实施计划)

> 本文档为 `node-server` 媒体模块（`media`）扩展 **Tag 管理能力** 的实施计划与接口契约指南，配套前端实施计划见 `node-manage/TODO.md`。
> 任何接手本任务的开发者或 AI Agent 请严格遵循 `node-server` 既有架构范式（`defineRoutes`、`__sqliteDB`、`inside` 主题隔离、`Tracer` SSE 推送）开展实现。

---

## 一、需求范围与约束

### 1. 功能边界（严格限定）
- **按分类查询 Tag**：查询时**必须传入 `categoryId`**（复用现有 `/media/display/getTags`）。
- **级联删除 Tag 及其关联视频**：删除指定分类下与该 Tag 关联的全部视频（复用现有视频级联删除逻辑，同步清理 MinIO、本地文件、标签映射、收藏、播单），并在全库无任何剩余引用时删除 `tags` 主表记录。
- **清理孤儿 Tag**：同步清理脏 `video_tag_map` 记录及 `tags` 表中无任何视频引用的孤儿标签。
- **明确不做**：不提供 Tag 重命名、不提供 Tag 合并、不提供独立预创建 Tag 接口。

### 2. 既有数据模型与安全约束
- **全局表特性**：`tags` 表结构为 `(id, name)` 且 `name` 全局唯一，**不含 `category_id` 与 `type(inside)` 字段**，通过 `video_tag_map(video_id, tag_id)` 关联到 `videos`。
- **禁止改动表结构**：本方案完全基于现有 `tags`、`video_tag_map`、`videos`、`categories` 表实现，不做破坏性表结构变更。
- **跨分类 / 跨 `inside` 隔离保护**：
  - 库内存在跨分类甚至跨普通区（`inside=0`）与私密区（`inside=1`）共用的 `tag_id`。
  - 级联删除必须限定在当前 `categoryId` 下，并校验 `checkCategoryExistsByInside(categoryId, inside)`；**绝不可跨分类删除其他分类视频**。
  - 删除完当前分类关联视频后，必须再次检查 `video_tag_map` 中全库是否仍有其他视频引用该 `tag_id`（含其他分类视频，或因处于 `ANALYZING`/`UPLOADING` 状态而被跳过删除的视频）；**仅当全库引用归零时，才从 `tags` 表物理删除该标签**。
- **孤儿标签隐私边界**：
  - 无引用的孤儿标签没有 `category_id` 与 `inside` 归属（可能来自已删除的私密区视频）。
  - 清理接口**仅返回清理数量统计，不得返回孤儿标签明文列表**，避免在普通主题下泄漏私密区标签信息。

---

## 二、数据库索引补齐（可选迁移）

`resource/application-sqlite.yaml` 中已声明 `CREATE INDEX idx_tag_video ON video_tag_map(tag_id)`，但历史存量库 `db/media.db` 尚未建立该索引（当前仅存在复合主键 `(video_id, tag_id)`）。随着 `video_tag_map` 映射量增长（当前约 7.5 万行），建议补充一次性升迁脚本以加速按 `tag_id` 反查与孤儿清理：

- 新增升迁脚本：`resource/execution/<timestamp>/media_index_video_tag_map_tag_id.sort_1.sql`
  ```sql
  CREATE INDEX IF NOT EXISTS `idx_tag_video` ON video_tag_map (`tag_id`);
  ```

---

## 三、API 接口契约

> **架构对齐说明**：后端已将原 `mediaManagementApi.js` 拆分为 `src/api/routes/media/manage/*` 模块，并抽象出 [mediaCheckSupporter.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/supporter/mediaCheckSupporter.js)（提供 `isInsideRequest`、`managementSupporter.{needSecret, checkInsideSecret}`、`displaySupporter.{needSecret, checkInsideSecret}`）。Tag 管理路由统一归口到 [tagManageApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/manage/tagManageApi.js)，鉴权统一复用 `needAuthSingleClient.MANAGE`。

### 1. 查询指定分类下的 Tag 列表（复用现有接口，无需改动）
- **路径**：`POST /media/display/getTags`（[mediaDisplayApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/mediaDisplayApi.js)）
- **鉴权与隔离**：`ignoreSecret: true` + `displaySupporter.checkInsideSecret(req)` + `allowCIDR`
- **请求体**：`{ categoryId: number, videoId?: number }`（已强制校验 `categoryId` 非空）
- **响应数据**：`Array<{ id: number, name: string, usageCount: number }>`（按 `usage_count DESC, name ASC` 排序）

### 2. 级联删除 Tag 及其关联视频（新增）
- **路径**：`POST /media/manage/tag/delete`（[tagManageApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/manage/tagManageApi.js)）
- **鉴权与隔离**：
  - **`ignoreSecret: true`** + `preCheck` 内调用 `managementSupporter.checkInsideSecret(req)`（注意：`needSecretFilter` 优先级高于 `preCheck`，使用 `checkInsideSecret` 区分普通/私密密钥时**必须**配置 `ignoreSecret: true`，不可同时配置 `needSecret`，否则 `inside=1` 的 Maple 请求会被 `needSecretFilter` 拦截）
  - `needAuth: needAuthSingleClient.MANAGE`
  - `allowCIDR`
  - **`maybeStream: true`**（与 `authorManageApi.js` 的 `/delete`、`videoManageApi.js` 的 `/deleteBatch` 一致，支持 SSE 流式推送进度与单条失败信息）
- **参数校验**：`checkInsideSecret(req) && checkBodyKeysNotBlank(req, ['id', 'categoryId'])`
- **请求体**：
  ```json
  {
    "id": 123,
    "categoryId": 1
  }
  ```
- **核心处理流程**：
  1. 解析 `inside = isInsideRequest(req) ? 1 : 0`，调用 `checkCategoryExistsByInside(categoryId, inside)` 校验分类合法性与主题匹配。
  2. 校验 `tagsRep.selectOneById(id)` 存在（不存在直接 `__throwMessage('Tag not found.')`）。
  3. 查询当前 `categoryId` 下关联该 `tagId` 的所有 `videoIds`（`videoTagMapRep.selectVideoIdsByTagId(id, categoryId)`）。
  4. 调用现有 `removeVideoBatch(videoIds)` 执行级联删除（已修复 `error?.msg || 'Remove video failed.'` SSE 错误推送；建议在视频量较大时适度推送 `Tracer.tryStreamMessage` 进度/心跳，避免大批量删除时连接长时间静默超时）。
  5. 再次查询当前 `categoryId` 下剩余视频数（`remainingVideos`）及全库引用状态 `videoTagMapRep.existsAnyVideoByTagId(id)`：
     - 若全库无任何视频再引用该 `id`，执行 `tagsRep.deleteOne(id)`，标记 `tagDeleted: true`；
     - 若仍存在其他分类引用或未删除成功的视频，保留 `tags` 表记录，标记 `tagDeleted: false`。
- **响应数据**：
  ```json
  {
    "totalVideos": 12,
    "remainingVideos": 0,
    "tagDeleted": true
  }
  ```
  > 注：`remainingVideos` 为再次查询当前 `categoryId` 下该 `tagId` 剩余关联视频数，便于前端提示部分视频因处于上传/分析状态未能删除。

### 3. 清理孤儿 Tag（新增）
- **路径**：`POST /media/manage/tag/clean`（[tagManageApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/manage/tagManageApi.js)）
- **鉴权与隔离**：`needSecret`（`managementSupporter.needSecret`）、`needAuth: needAuthSingleClient.MANAGE`、`allowCIDR`
- **请求体**：`{}`（无必填参数，孤儿标签不归属任何分类）
- **核心处理流程**：
  1. 先调用 `videoTagMapRep.deleteDirtyVideoTagMapping()` 清理指向已不存在视频的脏映射记录。
  2. 再调用 `tagsRep.deleteUnusedTags()` 物理删除 `tags` 表中在 `video_tag_map` 内无任何引用的记录。
- **响应数据**：
  ```json
  {
    "dirtyMappings": 0,
    "unusedTags": 185
  }
  ```

### 4. 兼容保留既有脏映射清理路由
- 现有 `POST /media/manage/videosTagMapping/clean`（允许 `NEED_AUTH_CLIENT.MANAGE` 与 `NEED_AUTH_CLIENT.API_POST`）保留不变，通过将 [tagManageApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/manage/tagManageApi.js) 的 `basePath` 调整为 `"/media/manage"`，在同一文件内同时承载 `/videosTagMapping/clean`、`/tag/delete`、`/tag/clean` 三个端点，保证向后兼容。

---

## 四、代码改动点与实施清单 (Checklist)

### 1. Repository 层
- [ ] 修改 `src/modules/media/repository/tagsRep.js`
  - [ ] 新增 `selectOneById(id)`：`SELECT id, name FROM tags WHERE id=?`
  - [ ] 新增 `deleteOne(id)`：`DELETE FROM tags WHERE id=?`
  - [ ] 新增 `deleteUnusedTags()`：`DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM video_tag_map vtm WHERE vtm.tag_id = tags.id)`，返回 `{ rows }`
- [ ] 修改 `src/modules/media/repository/videoTagMapRep.js`
  - [ ] 新增 `selectVideoIdsByTagId(tagId, categoryId)`：
    ```sql
    SELECT vtm.video_id
    FROM video_tag_map vtm
    INNER JOIN videos v ON v.id = vtm.video_id
    WHERE vtm.tag_id = ? AND v.category_id = ?
    ```
  - [ ] 新增 `existsAnyVideoByTagId(tagId)`：
    ```sql
    SELECT EXISTS(SELECT 1 FROM video_tag_map WHERE tag_id = ? LIMIT 1) AS [exists]
    ```

### 2. Service 层
- [ ] 修改 `src/modules/media/service/mediaVideoService.js`
  - [ ] 新增并导出 `deleteTag(tagId, categoryId, inside)`：
    - 校验分类 `inside` 归属与 tag 存在性
    - 查询指定分类下关联视频并调用 `removeVideoBatch(videoIds)`
    - 若视频数量较大（如 > 10），在循环或批次中推送 SSE 进度信息防止代理超时
    - 检查 `existsAnyVideoByTagId(tagId)`，仅在全库无引用时执行 `tagsRep.deleteOne(tagId)`
    - 返回 `{ totalVideos, remainingVideos, tagDeleted }`
  - [ ] 新增并导出 `cleanUnusedTags()`：
    - 依次执行 `deleteDirtyVideoTagMapping()` 与 `tagsRep.deleteUnusedTags()`
    - 记录日志并返回 `{ dirtyMappings, unusedTags }`

### 3. 路由层
- [ ] 修改 `src/api/routes/media/manage/tagManageApi.js`
  - [ ] 复用 `managementSupporter.{needSecret, checkInsideSecret}`、`isInsideRequest`（来自 `#modules/media/supporter/mediaCheckSupporter.js`）及 `needAuthSingleClient.MANAGE`
  - [ ] 导入 `deleteTag`、`cleanUnusedTags`（来自 `#modules/media/service/mediaVideoService.js`）与 `checkBodyKeysNotBlank`（来自 `#utils/preCheckUtil.js`）
  - [ ] 将 `basePath` 调整为 `"/media/manage"`，保留既有 `POST /videosTagMapping/clean` 兼容路由
  - [ ] 注册 `POST /tag/delete`（`ignoreSecret: true`、`needAuth`、`allowCIDR`、`maybeStream: true`、`preCheck: req => checkInsideSecret(req) && checkBodyKeysNotBlank(req, ['id', 'categoryId'])`）
  - [ ] 注册 `POST /tag/clean`（`needSecret`、`needAuth`、`allowCIDR`）

### 4. 数据库索引升迁
- [ ] 在 `resource/execution/` 下新增 `idx_tag_video` 建索引脚本并在存量 `media.db` 验证执行无误

### 5. 验证清单
- [ ] **主题隔离校验**：在 `inside=0` 下传入 `inside=1` 的 `categoryId` 调用 `/media/manage/tag/delete`，确认被 `checkCategoryExistsByInside` 拒绝。
- [ ] **跨分类保护校验**：对跨分类共用的 Tag 在分类 A 执行删除，确认仅删除分类 A 下视频，分类 B 下视频不受影响且 `tags` 主表记录保留（`tagDeleted: false`）。
- [ ] **正常级联删除校验**：对仅属于当前分类且视频均处于可删状态的 Tag 执行删除，确认关联视频（含 MinIO、收藏、播单、映射）与 `tags` 表记录一并清理（`tagDeleted: true`）。
- [ ] **不可删状态跳过校验**：若关联视频中存在 `ANALYZING` 或上传中存储任务，确认通过 SSE 返回错误提示、保留该视频及对应 `tags` 记录且 `remainingVideos > 0`。
- [ ] **孤儿清理校验**：调用 `/media/manage/tag/clean`，确认清理无引用标签且响应仅包含统计数字，不返回任何标签明文。
