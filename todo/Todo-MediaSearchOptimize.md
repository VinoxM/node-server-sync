# Media `searchVideos` 查询性能优化 (node-server 实施记录)

> 本文档记录 `node-server` 媒体模块 `searchVideos` 检索接口的 SQLite 复合索引补齐、多标签查询改写与收藏关联修复记录。

---

## 一、复合索引补齐

- [x] [application-sqlite.yaml](file:///home/coder/workspace/.gitea/node-server/resource/application-sqlite.yaml) 与升迁脚本 [media_index_videos_search.sort_1.sql](file:///home/coder/workspace/.gitea/node-server/resource/execution/20261201_115000/media_index_videos_search.sort_1.sql) 新增 `videos` 复合索引：
  - `idx_videos_cat_upload (category_id, upload_time DESC)`
  - `idx_videos_cat_size (category_id, total_size DESC)`
  - `idx_videos_cat_author_upload (category_id, author_id, upload_time DESC)`
  - 并移除已被最左前缀完全覆盖的冗余单列索引 `idx_video_category`

---

## 二、查询改写与缺陷修复

- [x] [tagsRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/repository/tagsRep.js)：新增 `selectIdsByNames(names)` 批量解析标签 ID。
- [x] [mediaVideoService.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/service/mediaVideoService.js)：
  - `searchVideos` 先去重并批量查 `tagIds`，存在无效标签时直接短路返回 `{ record: [], total: 0 }`；
  - 首页（`pageNum === 1`）且 `record.length < pageSize` 时跳过 `countForSearch`，非首页则通过 `Promise.all` 并行执行列表与计数查询。
- [x] [videosRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/repository/videosRep.js)：
  - `selectForSearch` 与 `countForSearch` 的多标签过滤由 `IN (... GROUP BY HAVING COUNT(DISTINCT))` 改写为逐个 `EXISTS (SELECT 1 FROM video_tag_map ...)`，直接命中主键覆盖索引；
  - `countForSearch` 将 `COUNT(DISTINCT tv.id)` 改为 `COUNT(*)`，消除多余的 `TEMP B-TREE`；
  - 修复 `favorites` 左连接缺少 `tf.user_id = ?` 的问题，命中 `UNIQUE(user_id, target_type, target_id)` 覆盖索引并杜绝多用户收藏重复行。

---

## 三、执行计划与功能验证

- [x] 基于 `media.db` 临时副本应用迁移脚本后实测 `EXPLAIN QUERY PLAN`：分类+上传时间、分类+大小、分类+作者、多标签过滤均转为 `CO-ROUTINE keys` + 复合覆盖索引扫描，`favorites` 转为覆盖索引 `SEARCH`；
- [x] 验证了不存在标签短路、重复标签去重、首页不足一页跳过计数、以及多用户收藏隔离无重复行。
