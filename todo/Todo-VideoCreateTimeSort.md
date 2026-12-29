# 视频创建时间排序 (node-server 实施记录)

> 创建时间: 2026-12-29
> 最后更新: 2026-12-29
>
> 配合前端记录见 `node-manage/todo/Todo-VideoCreateTimeSort.md`、`node-media/todo/Todo-VideoSortByTime.md`。

---

## 一、设计思路

- `videos.create_time` 已存在且已在 `selectForSearch` 中返回，仅排序分支未支持。
- 在 `searchOrderBy` 中增加 `createTime` 分支，按 `create_time` 排序并追加 `id` 作为次级排序键，保证批量写入同时间戳时分页顺序稳定。
- 新增 `create_time` 相关索引，避免按创建时间排序时全表排序。

---

## 二、改动清单 (Checklist)

- [x] `src/modules/media/repository/videosRep.js`：`searchOrderBy` 支持 `orderBy.type === 'createTime'`，并追加 `id` 次级排序。
- [x] `types/mediaTypes.d.ts`：`MediaSearchOptions.orderBy.type` 增加 `'createTime'`。
- [x] `resource/application-sqlite.yaml`：`videos` 表新增 `idx_video_create_time`、`idx_videos_cat_create`、`idx_videos_cat_author_create`。
- [x] `resource/execution/20261229_120000/media_index_videos_create_time.sort_1.sql`：幂等升迁 SQL。
- [x] 校验：
  - [x] `node --check src/modules/media/repository/videosRep.js` 通过。
  - [x] 临时 SQLite 库验证迁移 SQL 与 `EXPLAIN QUERY PLAN`，`create_time` 升/降序均命中索引。
  - [x] 与 `node-manage` `VideoManager` 页面联调验证排序结果与分页稳定性。
  - [x] 与 `node-media` 播放列表页联调验证上传时间/创建时间排序。
