# `node-server` 媒体收藏列表真分页扩展设计方案

> 本文档对应个人待办「`node-media` 播放历史/收藏视频列表优化」的后端配套改造（方案 B：收藏视频、收藏作者与播放历史全部支持服务端真分页）。  
> 配套前端设计见 [`node-media/todo/Todo-UserListPagination.md`](../../node-media/todo/Todo-UserListPagination.md)。

---

## 一、现状与改造目标

1. **现状**：
   - `POST /media/display/getUserPlayHistory` 已原生支持 `{ pageNum, pageSize }` 分页并返回 `{ total, pageNum, pageSize, record }`；
   - `POST /media/display/getFavoritesVideo` 与 `POST /media/display/getFavoritesAuthor` 目前仅全量查询并返回数组，未支持分页。
2. **目标**：
   - 为 `/getFavoritesVideo` 与 `/getFavoritesAuthor` 扩展可选分页入参 `{ pageNum, pageSize }`，返回结构与 `/getUserPlayHistory` 保持 100% 一致：`{ total, pageNum, pageSize, record }`；
   - **向后兼容**：当请求体未传 `pageNum` 且未传 `pageSize` 时，保持原样返回全量数组，不破坏任何既有调用方；
   - 统一 `pageSize` 合法范围保护（`1 ~ 120`，防恶意大页码拖垮查询）。

---

## 二、接口与数据层设计

### 1. 路由层 (`src/api/routes/media/mediaDisplayApi.js`)
- `POST /media/display/getFavoritesVideo`：透传 `{ pageNum: req.body?.pageNum, pageSize: req.body?.pageSize }` 给 `getUserFavorites(...)`；
- `POST /media/display/getFavoritesAuthor`：透传 `{ pageNum: req.body?.pageNum, pageSize: req.body?.pageSize }` 给 `getUserFavorites(...)`。

### 2. 服务层 (`src/modules/media/service/mediaFavoritesService.js`)
- 扩展 `getUserFavorites(userId, favoritesType, isInside, pagination = null)`：
  - 判断是否启用分页：`const paginated = pagination && (pagination.pageNum !== undefined || pagination.pageSize !== undefined)`；
  - 未启用分页：保持原查询直接返回数组；
  - 启用分页：
    - 归一化参数：`safePageNum = Math.max(1, Number.parseInt(pagination.pageNum, 10) || 1)`，`safePageSize = Math.min(120, Math.max(1, Number.parseInt(pagination.pageSize, 10) || 12))`；
    - 并行执行 `count` 与分页 `select`（`LIMIT ? OFFSET ?`），返回：
      ```json
      {
        "total": 42,
        "pageNum": 1,
        "pageSize": 12,
        "record": []
      }
      ```
- 顺手在 [`src/modules/media/service/mediaProgressService.js`](../src/modules/media/service/mediaProgressService.js#L109-L111) 对 `getUserMediaPlayHistory` 的 `safePageSize` 补充上限夹紧（`Math.min(120, ...)`），保持两套分页接口安全边界一致。

### 3. 仓储层 (`src/modules/media/repository/favoritesRep.js`)
- 新增总数统计方法（与列表查询保持完全一致的 `WHERE` 条件及 `isInside` 主题隔离）：
  - `countAuthorFavorites(userId, isInside)`
  - `countVideoFavorites(userId, isInside)`
- 扩展 `selectAuthorFavorites(userId, isInside, { limit, offset }?)` 与 `selectVideoFavorites(userId, isInside, { limit, offset }?)`：
  - 当提供 `limit` / `offset` 时在 `ORDER BY ... DESC` 后追加 `LIMIT ? OFFSET ?`。

---

## 三、验收与测试 Checklist (`node-server`)

- [x] **1.1** 更新 `src/modules/media/repository/favoritesRep.js`，新增 `countAuthorFavorites` / `countVideoFavorites` 并扩展列表查询支持 `LIMIT / OFFSET`。
- [x] **1.2** 更新 `src/modules/media/service/mediaFavoritesService.js` 与 `src/api/routes/media/mediaDisplayApi.js`，支持分页返回 `{ total, pageNum, pageSize, record }` 且兼容无参返回数组；同步夹紧 `mediaProgressService.js` 的 `pageSize` 上限。
- [x] **1.3** 新增单元测试 `test/mediaFavoritesPagination.test.js`（隔离临时 SQLite），验证：视频/作者收藏分页结果、总数准确、Indigo/Maple 主题隔离、`pageSize` 上下界夹紧以及无参向后兼容。
- [x] **1.4** 运行单元测试确认全部通过。
