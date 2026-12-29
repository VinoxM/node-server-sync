# 失败媒体资源自动重试状态轮询 (node-server 实施记录)

> 创建时间: 2026-12-29
> 最后更新: 2026-12-29
>
> 配套前端记录见 `node-manage/todo/Todo-MediaFailedSourcePolling.md`。

---

## 一、设计思路

- 后端已存在 FAILED 资源自动重试机制（HTTP(s) 来源，指数退避，最多 3 次 / 1 小时窗口），但前端此前不轮询 FAILED 源，无法感知自动重试的恢复过程。
- `multiStatus` 为每个查询的 source 增补 `retrying` 标记（依据自动重试存储中 `dueAt` 是否存在），供前端判断是否继续轮询，避免对不可重试/重试耗尽的 FAILED 源无限轮询。

---

## 二、改动清单 (Checklist)

- [x] `src/modules/media/service/minio/mediaMinioStateService.js`：新增 `selectPendingRetryMinioIds`，批量返回存在待执行自动重试排期（`dueAt != null`）的 MinIO 资源 ID。
- [x] `src/api/routes/media/manage/storageManageApi.js`：`/multiStatus` 返回的每个 source 增加 `retrying` 字段。
- [x] 校验：
  - [x] `node --check` 校验 `mediaMinioStateService.js`、`storageManageApi.js` 通过。
  - [x] 联调验证：FAILED 源自动重试期间前端持续轮询并同步状态，重试耗尽后停止轮询。
