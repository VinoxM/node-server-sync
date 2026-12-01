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
