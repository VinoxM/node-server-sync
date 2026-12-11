# 番剧 RSS 收藏模块领域归位与跨库迁移设计 (`node-server`)

> 本文档规划将原位于 `account` 域的番剧 RSS 订阅收藏功能（`user_rss_favorites` 表、`rssFavoritesRep` / `rssFavoritesService` 及 `/favorites/*` 路由）整体归位至 `anime` 域，并同步收紧客户端权限至 `client-anime`。
>
> - **方案选择**：**方案 A**（表、服务模块、路由文件与 URL 路径彻底统一归位至 `anime` 域，配合 `node-anime` 同步切换）
> - **跨仓库联调引用**：前端对端文档 [`../node-anime/todo/Todo-AnimeFavoritesMigration.md`](../../node-anime/todo/Todo-AnimeFavoritesMigration.md)（已完成代码同步与生产构建）
> - **关联文档**：[`Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md)、[`Todo-AccountLifecycleAndProfile.md`](./Todo-AccountLifecycleAndProfile.md)、[`Todo-UnifiedDeviceAuth.md`](./Todo-UnifiedDeviceAuth.md)

---

## 一、背景与现状问题

当前番剧 RSS 订阅收藏功能横跨 `account` 与 `anime` 两个领域，存在 4 处历史架构割裂：

1. **数据库归属错位**：[`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml) 中 `account` 库其余 4 张表（`auth_user`、`user_roles`、`user_devices`、`user_api_tokens`）均为纯身份/权限/会话基础设施，唯独 `user_rss_favorites` 是番剧 RSS 业务关联表；而同项目先例 `media` 域的收藏表 `favorites` 直接放在 `media` 库中。
2. **跨库二次查询与缺少反查索引**：[`animeService.js`](../src/modules/anime/service/animeService.js) 与 [`rssTaskService.js`](../src/modules/anime/service/rss/rssTaskService.js) 需先查 `account.db`，再回 `anime.db` 拼 `IN (...)`；同时 [`notificationService.js`](../src/modules/notification/service/notificationService.js) 追番更新推送按 `rss_subs_id` 反查 `uid`，但旧表仅建了 `UNIQUE(uid, rss_subs_id)` 联合索引，缺少 `rss_subs_id` 单独索引。
3. **代码与路由路径游离**：[`src/modules/account/repository/rssFavoritesRep.js`](../src/modules/account/repository/rssFavoritesRep.js)、[`src/modules/account/service/rssFavoritesService.js`](../src/modules/account/service/rssFavoritesService.js) 与 [`src/api/routes/account/favoritesApi.js`](../src/api/routes/account/favoritesApi.js)（`/favorites/*`）散落在 `account` 目录下，实际全站仅 `node-anime` 调用。
4. **客户端权限未收紧**：`/favorites/*` 当前 `needAuth` 为 `authAuthenticated()`（任意已登录客户端均可访问），未按最小权限原则收紧为 `[NEED_AUTH_CLIENT.ANIME]`。

---

## 二、数据库表结构变更与跨库无损迁移方案

### 2.1 目标表定义（`anime` 库）

在 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml) 中：
- **`anime` 库新增 `user_rss_favorites` 表**（补齐 `AUTOINCREMENT` 与 `rss_subs_id` 反查索引）：

```sql
CREATE TABLE IF NOT EXISTS user_rss_favorites (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uid` INTEGER NOT NULL,
  `rss_subs_id` INTEGER NOT NULL,
  CONSTRAINT `idx_uid_rss_id` UNIQUE (`uid`, `rss_subs_id`)
);
CREATE INDEX IF NOT EXISTS `idx_user_rss_favorites_subs_id` ON user_rss_favorites(`rss_subs_id`, `uid`);
```

- **`account` 库移除新库初始化表项**：新环境不再在 `account.db` 创建 `user_rss_favorites`（存量环境中的旧表暂保留一版不立即 `DROP`，确保异常可无损回滚）。

> **索引收益**：`idx_user_rss_favorites_subs_id(rss_subs_id, uid)` 为覆盖索引，[`selectUserFavoritesBySubsIds`](../src/modules/account/repository/rssFavoritesRep.js) 与 [`selectUidAndSubsBySubsIds`](../src/modules/account/repository/rssFavoritesRep.js)（追番更新定向通知）可走 `COVERING INDEX` 零回表查询。

### 2.2 幂等跨库版本化迁移脚本（`resource/execution/20261211_110000/`）

遵循 [`20261208_100000/`](../resource/execution/20261208_100000/)（`sync_devices` → `user_devices`）两段式跨库迁移范式：

1. **`anime_user_rss_favorites.sort_1.sql`**（目标库：`anime`）：
   - 幂等创建 `anime.db -> user_rss_favorites` 及 `idx_user_rss_favorites_subs_id` 索引。
2. **`anime_migrate_user_rss_favorites.sort_2.js`**（`dbs: ['anime']`）：
   - 尝试从 `account` 库读取 `SELECT uid, rss_subs_id AS rssSubscribeId FROM user_rss_favorites`；若源表不存在（全新部署）则安全跳过并打 `INFO` 日志；
   - 在 `anime` 库事务内逐条执行 `INSERT OR IGNORE INTO user_rss_favorites (uid, rss_subs_id) VALUES (?, ?)`，完全幂等，可安全重复执行；
   - 迁移完成后统计并打印迁移行数（`migrated / total`），不删除 `account.db` 原表以便回滚；待线上稳定运行一个版本后，再按需通过独立清理迁移 `DROP TABLE IF EXISTS user_rss_favorites`（`account` 库）。

---

## 三、后端代码、路由与权限收紧方案

### 3.1 模块文件归位

| 原路径 | 目标路径 | 变更要点 |
| :--- | :--- | :--- |
| `src/modules/account/repository/rssFavoritesRep.js` | `src/modules/anime/repository/rssFavoritesRep.js` | `dbName` 从 `'account'` 改为 `'anime'`；`insertUserFavorite` 简化为 `INSERT OR IGNORE INTO user_rss_favorites(uid, rss_subs_id) VALUES (?, ?)` |
| `src/modules/account/service/rssFavoritesService.js` | `src/modules/anime/service/rssFavoritesService.js` | 切换导入 `#modules/anime/repository/rssFavoritesRep.js`；保留全部 5 个导出函数签名不变 |
| `src/api/routes/account/favoritesApi.js` | `src/api/routes/anime/animeFavoritesApi.js` | 路由迁至 `/anime/favorites/*`，收紧权限与密钥（见 3.2） |

**同步更新全站引用方**：
- [`src/modules/anime/service/animeService.js`](../src/modules/anime/service/animeService.js)：导入路径改为 `#modules/anime/service/rssFavoritesService.js`
- [`src/modules/anime/service/rss/rssTaskService.js`](../src/modules/anime/service/rss/rssTaskService.js)：导入路径改为 `#modules/anime/service/rssFavoritesService.js`
- [`src/modules/notification/service/notificationService.js`](../src/modules/notification/service/notificationService.js)：导入路径改为 `#modules/anime/service/rssFavoritesService.js`

### 3.2 路由契约与权限收紧（方案 A）

新模块 [`src/api/routes/anime/animeFavoritesApi.js`](../src/api/routes/anime/animeFavoritesApi.js)：

- **`basePath`**：`/anime/favorites`
- **`defaults`**：
  ```js
  defaults: {
      needSecret: () => 'mAou5820.anime.favorites',
      needAuth: authAuthenticated([NEED_AUTH_CLIENT.ANIME])
  }
  ```
- **接口清单**（请求体与响应结构保持 100% 不变）：

| 路由 | Method | 原路径 | 鉴权策略 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `/anime/favorites/getUserSubscriptions` | `POST` | `/favorites/getUserSubscriptions` | `authAuthenticated([NEED_AUTH_CLIENT.ANIME])` | 查询当前用户在指定范围内的 RSS 订阅收藏 ID 列表 |
| `/anime/favorites/userSubscription/add` | `POST` | `/favorites/userSubscription/add` | `authAuthenticated([NEED_AUTH_CLIENT.ANIME])` | 添加一条 RSS 订阅收藏 |
| `/anime/favorites/userSubscription/del` | `POST` | `/favorites/userSubscription/del` | `authAuthenticated([NEED_AUTH_CLIENT.ANIME])` | 取消一条 RSS 订阅收藏 |

> **下线策略（已确认）**：前后端同步发布，直接下线旧 `/favorites/*` 路径，不保留过渡兼容路由。

### 3.3 用户硬删除级联同步调整

修改 [`src/modules/account/service/accountService.js`](../src/modules/account/service/accountService.js) 的 `deleteUserByAdmin`：
- **Step 2（外围业务库清理）**新增 `anime` 库清理分支（与 `magic_book`、`media`、`socket` 完全对称）：
  ```js
  if (isSqliteDbConfigured('anime')) {
      const res = await __sqliteDB.delete(`DELETE FROM user_rss_favorites WHERE uid = ?`, [uid], null, 'anime');
      purged.animeFavorites = Number(res?.rows || 0);
  }
  ```
- **Step 3（`account` 库事务）**移除 `DELETE FROM user_rss_favorites WHERE uid = ?`（兼容处理：若旧 `account.db` 仍残留该表，可不做硬依赖以避免新环境表不存在报错）。

---

## 四、跨仓库联调：`node-anime` 改造清单

仅涉及 1 个文件（[`../node-anime/src/api/favoritesService.js`](../../node-anime/src/api/favoritesService.js)）：

```js
// Before:
const favoritesApi = createHttp('/favorites', 'mAou5820.userFavorites', animeClientHeaders);

// After:
const favoritesApi = createHttp('/anime/favorites', 'mAou5820.anime.favorites', animeClientHeaders);
```

- 其余 3 处业务页面调用（`AnimeFilterView.vue`、`AnimeInformation.vue`、`AnimeCalendar.vue`）均通过 `favoritesService` 封装调用，**零改动**；
- `node-anime` 已默认携带 `animeClientHeaders`（`client-anime`）与 `generateAuthOptions(options)`，权限收紧后直接兼容；
- 实施时同步在 `../node-anime/todo/Todo-AnimeFavoritesMigration.md` 建档并回填联调结果。

---

## 五、测试与验证计划

1. **新增隔离迁移与业务单测（`test/animeFavoritesMigration.test.js`）**：
   - 构造隔离临时 `account.db`（预置旧 `user_rss_favorites` 数据）与 `anime.db`；
   - 执行 `20261210_170000` 迁移批次（含重复执行幂等性断言），验证数据完整迁入 `anime.db` 且 `EXPLAIN QUERY PLAN` 命中 `idx_user_rss_favorites_subs_id` 覆盖索引；
   - 验证 `/anime/favorites/*` 路由权限收紧：`client-anime` 放行，`client-media` / `client-manage` / `client-account` 返回 `401`；
   - 验证 `addUserFavorite` / `filterUserRssFavoritesWithUid` / `removeUserFavorite` / `listUserRssFavoritesBySubsIds` 端到端正常。
2. **同步更新既有单测**：
   - [`test/accountLifecycleAndProfile.test.js`](../test/accountLifecycleAndProfile.test.js)：补充 `anime` 隔离库并在 `anime.db` 写入 `user_rss_favorites`，验证硬删除用户时 `purged.animeFavorites` 正确级联清理；
   - [`test/notificationSse.test.js`](../test/notificationSse.test.js)：更新 `rssFavoritesService` 导入路径与隔离库配置（确保 `anime` 库加载 `user_rss_favorites`）；
   - [`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js)：验证新路由模块通过全站 5 条路由权限不变量审计。

---

## 六、实施 Checklist

### Phase 1：数据库 DDL 与跨库迁移脚本（`node-server`）
- [x] **1.1 更新 `resource/application-sqlite.yaml`**：将 `user_rss_favorites` 表（含 `AUTOINCREMENT`）及覆盖索引 `idx_user_rss_favorites_subs_id(rss_subs_id, uid)` 迁至 `anime` 库定义下，并从 `account` 库移除。
- [x] **1.2 编写跨库迁移脚本**：新增 [`resource/execution/20261211_110000/anime_user_rss_favorites.sort_1.sql`](../resource/execution/20261211_110000/anime_user_rss_favorites.sort_1.sql) 与 [`anime_migrate_user_rss_favorites.sort_2.js`](../resource/execution/20261211_110000/anime_migrate_user_rss_favorites.sort_2.js)（单事务 `INSERT OR IGNORE` 幂等搬运，`execRes.rows` 准确统计迁移行数）。

### Phase 2：代码归位、权限收紧与级联清理（`node-server`）
- [x] **2.1 迁移 Repository 与 Service**：将 [`rssFavoritesRep.js`](../src/modules/anime/repository/rssFavoritesRep.js)、[`rssFavoritesService.js`](../src/modules/anime/service/rssFavoritesService.js) 迁入 `src/modules/anime/` 并切换为 `anime` 库，物理移除旧文件。
- [x] **2.2 迁移并收紧路由**：新增 [`src/api/routes/anime/animeFavoritesApi.js`](../src/api/routes/anime/animeFavoritesApi.js)（`/anime/favorites/*` + `mAou5820.anime.favorites` + `authAuthenticated([NEED_AUTH_CLIENT.ANIME])` + `req.actor?.uid`），物理移除 `src/api/routes/account/favoritesApi.js`。
- [x] **2.3 更新内部引用与硬删除级联**：更新 `animeService.js`、`rssTaskService.js`、`notificationService.js` 导入路径；调整 `accountService.js#deleteUserByAdmin` 在 Step 2 清理 `anime` 库 `user_rss_favorites` 并记入 `purged.animeFavorites`。

### Phase 3：单测与自动验证（`node-server`）
- [x] **3.1 新增迁移与权限单测**：新增 [`test/animeFavoritesMigration.test.js`](../test/animeFavoritesMigration.test.js)（跨库迁移幂等、`EXPLAIN QUERY PLAN` 命中 `COVERING INDEX`、CRUD 幂等、`client-anime` 客户端隔离）。
- [x] **3.2 更新并回归全套单测**：更新 `accountLifecycleAndProfile.test.js`、`notificationSse.test.js`，通过 `node --check` 与全套隔离单测 **39 / 39** 回归。

### Phase 4：前端联调与收尾（`node-anime`）
- [x] **4.1 前端切换新路径与密钥**：同步更新 [`../node-anime/src/api/favoritesService.js`](../../node-anime/src/api/favoritesService.js)（`/anime/favorites` + `mAou5820.anime.favorites`），建档 [`../node-anime/todo/Todo-AnimeFavoritesMigration.md`](../../node-anime/todo/Todo-AnimeFavoritesMigration.md) 并通过 `npm run build` 验证。
- [ ] **4.2 线上验证与旧表收尾**（待联调）：确认线上迁移后追番收藏、追番更新 SSE 通知、账号硬删除全部正常，后续择机清理 `account.db` 残留旧表。

---

## 七、已确认决策记录

1. **新路径通信密钥**：采用独立密钥 `'mAou5820.anime.favorites'`（与 `/anime/subject`、`/anime/rss/task` 命名风格一致）。
2. **旧路径下线策略**：前后端同步发版，直接下线旧 `/favorites/*` 路由（已移除 `src/api/routes/account/favoritesApi.js`），不保留兼容过渡路由。
3. **当前状态**：**Phase 1 ~ 3 与 Phase 4.1 已全部实施并通过自动验证**，仅剩 Phase 4.2 线上联调与后续旧表清理。
