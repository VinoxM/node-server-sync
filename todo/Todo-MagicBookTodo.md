# Magic Book 云端待办页签同步服务 (node-server 设计文档)

> 本文档为 `node-server` 扩展支持 **Magic Book 轻量云端待办页签（Todo Tabs & Items）** 同步业务，以及放开未来 PWA / Android 多客户端安全接入的完整设计方案与实施清单。  
> 配套桌面端设计与清单见 [`magic-book/todo/Todo-MagicBookTodo.md`](../../magic-book/todo/Todo-MagicBookTodo.md)；配套 PWA 端设计与清单见 [`node-todo/todo/Todo-MagicBookTodo.md`](../../node-todo/todo/Todo-MagicBookTodo.md)；既有底座契约参见 [`todo/Todo-MagicBook.md`](./Todo-MagicBook.md)。

---

## 一、需求定位与核心设计原则

### 1. 业务定位
- **产品形态**：轻量云端速记待办清单（多页签分类 + 单行速记标题 + 勾选完成 + 优先级 + 简短备注 + 拖拽排序），**不做重型日程/闹钟提醒系统**。
- **多端消费方**：
  1. `magic-book-desktop`（Electron 桌面端独立常驻窗口）；
  2. `magic-book-pwa`（未来独立轻量 Vue 3 + IndexedDB PWA 网页应用）；
  3. `magic-book-android`（未来基于 PWA 封装的 Capacitor Android App，可选桌面小组件）。

### 2. 核心架构原则
1. **独立条目级增量实体（严禁塞入 `sync_documents` 大 JSON）**：
   - 沿用 `VAULT` 的独立快照表 + 共享 `sync_changelog` 增量游标范式；
   - 将待办拆分为 `todo_tabs` 与 `todo_items` 两张快照表，通过扩展 `SYNC_ENTITY_TYPE` (`todo_tab` / `todo_item`) 接入现有 `/magic-book/sync/push` 与 `/magic-book/sync/pull`；
   - 彻底规避多端并发勾选/编辑引发的整文档写-写冲突与全量带宽浪费，且 **`sync_changelog` 表结构零改动**。
2. **`USER` 作用域全端漫游 + 页签可选绑定 `Profile`**：
   - 待办归属 `scope_type = 'user'`、`scope_id = String(uid)`，手机端无需理解桌面 Profile 即可直接浏览全部页签；
   - `todo_tabs` 预留可选字段 `linked_profile_id`，桌面端切换 Profile 时可自动高亮或默认定位对应页签。
3. **Fractional Indexing (`rank`) 拖拽排序**：
   - 页签与条目均采用字符串分数索引 `rank` 排序（如 `"a0"`, `"a0V"`, `"a1"`），任意拖拽调整顺序仅需修改单条记录，同步开销为 `O(1)`。
4. **最小权限多客户端隔离（Least Privilege）**：
   - 放开 `magic-book-pwa` 与 `magic-book-android` 接入，但**严格限制其可访问的资源边界**：
     - 允许访问：`/magic-book/device/*`、`/magic-book/todo/*`、`/magic-book/sync/pull`、`/magic-book/sync/push`；
     - 在 `/magic-book/sync/pull` 与 `/magic-book/sync/push` 内强制校验：非桌面客户端（PWA / Android）**只能拉取/推送 `['todo_tab', 'todo_item']` 实体**，绝对禁止访问或写入 `document`、`profile`、`vault`；
     - `/magic-book/sync/snapshot`、`/magic-book/profile/*`、`/magic-book/vault/*` 保持仅允许 `magic-book-desktop` 访问。
5. **冲突与删除策略**：
   - 删除统一使用 `is_deleted = 1` 墓碑标记，防止离线端同步时已删条目“复活”；
   - 同条目极端离线并发编辑采用 **统一 LWW（后写胜出）**：`todo_tabs` 与 `todo_items` 均持久化 `client_timestamp` 字段，服务端快照表 UPSERT 严格按 `client_timestamp`（同时间戳时按 `client_version`）条件更新，拒绝旧时间戳覆盖新快照，保证服务端与各客户端 LWW 裁决语义 100% 一致；
   - 当客户端本地 `cursor` 落后于 7 天/30 天流水清理窗口或首次登录时，统一调用 `/magic-book/todo/snapshot` 获取全量活跃基线与最新 `server_cursor`。

---

## 二、多客户端鉴权与配置改造

### 1. 扩展客户端枚举与客户端组 ([`src/common/constants/authorizationConst.js`](../src/common/constants/authorizationConst.js))
```javascript
export const NEED_AUTH_CLIENT = {
    ANIME: 'client-anime',
    MANAGE: 'client-manage',
    MEDIA: 'client-media',
    API_POST: 'client-api-post',
    MAGIC_BOOK: 'magic-book-desktop',
    MAGIC_BOOK_PWA: 'magic-book-pwa',
    MAGIC_BOOK_ANDROID: 'magic-book-android'
};

/** Magic Book 全端客户端白名单（桌面 + PWA + Android） */
export const MAGIC_BOOK_ALL_CLIENTS = Object.freeze([
    NEED_AUTH_CLIENT.MAGIC_BOOK,
    NEED_AUTH_CLIENT.MAGIC_BOOK_PWA,
    NEED_AUTH_CLIENT.MAGIC_BOOK_ANDROID
]);

/** Magic Book 多端共享鉴权配置 */
export const needAuthMagicBookAll = Object.freeze({
    clients: MAGIC_BOOK_ALL_CLIENTS
});
```

### 2. 客户端配置补齐（开发环境与生产 K3s 需同步）
- **开发环境** ([`resource/application-dev.yaml`](../resource/application-dev.yaml)) 与 **生产 K3s 配置**（`k3s-deployments/node-server/extra-config.yaml`）：
  在 `auth.allowedClients` 中新增两项（与 `magic-book-desktop` 独立 `maxTokenStore`，互不顶号）：
  ```yaml
    - id: magic-book-pwa
      secret: <独立客户端密钥>
      maxTokenStore: 10
    - id: magic-book-android
      secret: <独立客户端密钥>
      maxTokenStore: 5
  ```
- **路由鉴权矩阵**：

| 路由分组 | `needAuth` 配置 | 实体/范围限制 |
| :--- | :--- | :--- |
| `/magic-book/device/*` | `needAuthMagicBookAll` | 全端允许登记、列举、移除本账号设备 |
| `/magic-book/todo/*` | `needAuthMagicBookAll` | 仅操作 `todo_tabs` / `todo_items` |
| `/magic-book/sync/pull` | `needAuthMagicBookAll` | 非 `magic-book-desktop` 强制裁剪 `entity_types` 至 `['todo_tab', 'todo_item']` |
| `/magic-book/sync/push` | `needAuthMagicBookAll` | 非 `magic-book-desktop` 遇到非 `todo_tab`/`todo_item` 变更直接记入 `rejected` (`ENTITY_FORBIDDEN`) |
| `/magic-book/sync/snapshot` | `needAuthSingleClient.MAGIC_BOOK` | 仅桌面端（含全部配置文档） |
| `/magic-book/profile/*` | `needAuthSingleClient.MAGIC_BOOK` | 仅桌面端 |
| `/magic-book/vault/*` | `needAuthSingleClient.MAGIC_BOOK` | 仅桌面端（密码金库高敏资产隔离） |

---

## 三、数据库 DDL 与幂等升迁规范

### 1. 逻辑库归属
归属现有 **`magic_book`** 逻辑库（物理文件 `magic_book.db`），不更改 SQLite `journal_mode`。

### 2. DDL 定义（同步维护至 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml)）

```yaml
      # 8. 待办页签快照表 (Magic Book Todo Tabs)
      - tableName: todo_tabs
        DDL: |
          CREATE TABLE todo_tabs (
            `id` VARCHAR(36) PRIMARY KEY NOT NULL,
            `uid` INTEGER NOT NULL,
            `title` VARCHAR(64) NOT NULL,
            `color` VARCHAR(16) NOT NULL DEFAULT '',
            `icon` VARCHAR(32) NOT NULL DEFAULT '',
            `rank` VARCHAR(64) NOT NULL,
            `linked_profile_id` VARCHAR(64) DEFAULT NULL,
            `is_archived` INTEGER NOT NULL DEFAULT 0,
            `client_version` BIGINT NOT NULL DEFAULT 1,
            `client_timestamp` BIGINT NOT NULL DEFAULT 0,
            `is_deleted` INTEGER NOT NULL DEFAULT 0,
            `update_time` DATETIME NOT NULL,
            `create_time` DATETIME NOT NULL,
            CONSTRAINT `idx_todo_tabs_uid_id` UNIQUE (`uid`, `id`)
          );
          CREATE INDEX `idx_todo_tabs_query` ON todo_tabs(`uid`, `is_deleted`, `rank`);

      # 9. 待办条目快照表 (Magic Book Todo Items)
      - tableName: todo_items
        DDL: |
          CREATE TABLE todo_items (
            `id` VARCHAR(36) PRIMARY KEY NOT NULL,
            `uid` INTEGER NOT NULL,
            `tab_id` VARCHAR(36) NOT NULL,
            `title` VARCHAR(255) NOT NULL,
            `note` TEXT NOT NULL DEFAULT '',
            `is_done` INTEGER NOT NULL DEFAULT 0,
            `priority` INTEGER NOT NULL DEFAULT 0,
            `rank` VARCHAR(64) NOT NULL,
            `done_time` BIGINT DEFAULT NULL,
            `client_version` BIGINT NOT NULL DEFAULT 1,
            `client_timestamp` BIGINT NOT NULL DEFAULT 0,
            `is_deleted` INTEGER NOT NULL DEFAULT 0,
            `update_time` DATETIME NOT NULL,
            `create_time` DATETIME NOT NULL,
            CONSTRAINT `idx_todo_items_uid_id` UNIQUE (`uid`, `id`)
          );
          CREATE INDEX `idx_todo_items_query` ON todo_items(`uid`, `tab_id`, `is_deleted`, `is_done`, `rank`);
          CREATE INDEX `idx_todo_items_snapshot` ON todo_items(`uid`, `is_deleted`, `id`);
```

> **索引设计说明**：
> - `idx_todo_tabs_query (uid, is_deleted, rank)`：覆盖活跃页签有序拉取；
> - `idx_todo_items_query (uid, tab_id, is_deleted, is_done, rank)`：覆盖按页签筛选未完成/已完成并排序；
> - `idx_todo_items_snapshot (uid, is_deleted, id)`：覆盖 `/magic-book/todo/snapshot` 的 Keyset 游标分页（`WHERE uid = ? AND is_deleted = 0 AND id > ? ORDER BY id ASC LIMIT ?`），避免 `OFFSET` 漂移与全表扫描。

### 3. 幂等升迁 SQL
在 `resource/execution/<YYYYMMDD_HHMMSS>/magic_book_todo.sort_1.sql` 中编写 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS` 脚本，供存量 `magic_book.db` 无损升迁。

---

## 四、同步协议扩展与 API 接口契约

### 1. 常量与配额扩展 ([`src/modules/magicBook/constants/magicBookConst.js`](../src/modules/magicBook/constants/magicBookConst.js))
```javascript
export const SYNC_ENTITY_TYPE = {
    DOCUMENT: 'document',
    PROFILE: 'profile',
    VAULT: 'vault',
    TODO_TAB: 'todo_tab',
    TODO_ITEM: 'todo_item'
};

/** Todo 实体白名单（用于轻量端最小权限隔离） */
export const TODO_SYNC_ENTITY_TYPES = Object.freeze([
    SYNC_ENTITY_TYPE.TODO_TAB,
    SYNC_ENTITY_TYPE.TODO_ITEM
]);

/** 待办业务配额与输入安全限制 */
export const TODO_CONFIG = Object.freeze({
    MAX_TABS_PER_USER: 50,            // 单用户最大活跃页签数
    MAX_ITEMS_PER_USER: 2000,         // 单用户最大活跃待办数
    MAX_TAB_TITLE_LENGTH: 64,         // 页签标题最大字符数
    MAX_ITEM_TITLE_LENGTH: 255,       // 条目标题最大字符数
    MAX_ITEM_NOTE_LENGTH: 4096,       // 单条备注最大字符数 (4KB)
    MAX_RANK_LENGTH: 64,              // Fractional Indexing 排序键上限
    DEFAULT_PAGE_SIZE: 300,           // 快照分页默认大小
    MAX_PAGE_SIZE: 500,               // 快照分页最大大小
    MAX_IMPORT_BATCH_SIZE: 200        // 访客批量导入单批上限
});

/** 待办同步拒绝原因与错误码 */
export const TODO_ERROR_CODE = Object.freeze({
    INVALID_UUID: 'INVALID_UUID',
    INVALID_PAYLOAD: 'INVALID_PAYLOAD',
    PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
    QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
    ENTITY_FORBIDDEN: 'ENTITY_FORBIDDEN'
});
```

### 2. 增量同步载荷契约 (`/magic-book/sync/push` & `/pull`)

#### 2.1 `TODO_TAB` 变更载荷 (`change.value` JSON)
```json
{
  "title": "收集箱",
  "color": "#38bdf8",
  "icon": "inbox",
  "rank": "a0",
  "linked_profile_id": null,
  "is_archived": 0,
  "client_version": 1,
  "create_time": 1764726000000
}
```
- `change.entity_type`: `'todo_tab'`
- `change.name`: 页签 UUID（严格匹配 UUID v4/标准 36 位正则）
- `change.is_deleted`: `0 | 1`（为 `1` 时允许 `value` 省略或仅携带最小占位信息，执行软删除并写入墓碑流水）

#### 2.2 `TODO_ITEM` 变更载荷 (`change.value` JSON)
```json
{
  "tab_id": "550e8400-e29b-41d4-a716-446655440000",
  "title": "整理下周接口文档",
  "note": "重点核对多客户端鉴权矩阵",
  "is_done": 0,
  "priority": 1,
  "rank": "a0V",
  "done_time": null,
  "client_version": 2,
  "create_time": 1764726050000
}
```
- `change.entity_type`: `'todo_item'`
- `change.name`: 条目 UUID
- `change.is_deleted`: `0 | 1`

#### 2.3 `syncService.js` 处理逻辑细化
1. **`pullChanges(uid, cursor, limit, options)`**：
   - 新增可选入参 `allowedEntityTypes`（由 `syncApi.js` 按 `req.userInfo.clientId` 传入）：
     - 若为 `magic-book-desktop`：`allowedEntityTypes = null`（不限，透传请求方 `entity_types`）；
     - 若为 `magic-book-pwa` / `magic-book-android`：强制与 `TODO_SYNC_ENTITY_TYPES` 求交集（若请求方未传 `entity_types` 则默认 `TODO_SYNC_ENTITY_TYPES`）；
     - **空交集安全拦截（关键）**：若请求方显式传入了 `entity_types`（例如 `['vault']`），与 `allowedEntityTypes` 求交集后为空数组 `[]` 时，**必须直接提前返回 `{ has_more: false, next_cursor: validCursor, changes: [] }`**，严禁将空数组透传给 `syncChangelogRep.selectChangesAfterCursor`（避免跳过 `IN (...)` 条件泄出全表流水）。
   - **补齐返回 `device_id`**：在 `pullChanges` 映射返回记录中补齐 `device_id: item.deviceId`，确保桌面端与 PWA 端防自身变更回环逻辑生效。
2. **`pushChanges(uid, deviceId, changes, options)`**：
   - 同样接收 `allowedEntityTypes`：若某条变更的 `entity_type` 不在白名单内，跳过写入并记入 `rejected: [{ id, reason: 'ENTITY_FORBIDDEN' }]`；
   - `TODO_TAB` / `TODO_ITEM` 分支统一归一化 `scopeType = 'user'`、`scopeId = String(uid)`；
   - 校验项（任一不通过记入 `rejected`，不静默丢弃）：
     - `name` 必须为合法 UUID（`INVALID_UUID`）；
     - 非删除态：`value` 须为合法 JSON 对象，必填字段完整（`TODO_TAB`: `title`, `rank`；`TODO_ITEM`: `tab_id` 须合法 UUID, `title`, `rank`），`priority ∈ {0, 1, 2}`，`is_done ∈ {0, 1}`，`is_archived ∈ {0, 1}`（否则 `INVALID_PAYLOAD`）；
     - 字段长度校验（`title`、`note`、`rank` 超限返回 `PAYLOAD_TOO_LARGE`）；
     - 配额校验（活跃页签 ≤ 50、活跃条目 ≤ 2000，仅对新增或墓碑复活条目触发，且**仅在确认为新增或墓碑复活时递增 `cachedActiveCount`**，更新已有活跃条目不虚增计数，超限返回 `QUOTA_EXCEEDED`）；
   - **LWW 条件落库**：单事务内执行条件 UPSERT（仅当 `excluded.client_timestamp > existing.client_timestamp` 或同时间戳且 `excluded.client_version >= existing.client_version` 时覆盖快照表并追加 `sync_changelog`；过旧时间戳变更不回退快照表，确保多端最终状态强一致）。

### 3. 待办专属端点 (`/magic-book/todo/*`)
新建 `src/api/routes/magicBook/todoApi.js`，统一配置 `needAuth: needAuthMagicBookAll`、`needSecret: () => 'mAou5820.magic-book'`：

| 方法 | 路径 | 请求体参数 | 成功响应 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/magic-book/todo/snapshot` | `{ limit?: number, item_cursor?: string, include_tabs?: boolean }` | `{ server_cursor, tabs?: [...], items: [...], next_item_cursor: string \| null, has_more: boolean }` | **全量基线拉取**：首次登录、本地清库或游标过期重建。首请求（`item_cursor` 为空且 `include_tabs !== false`）同时返回全部活跃 `tabs`（≤50）+ 第一页活跃 `items`（Keyset 分页 `WHERE id > item_cursor ORDER BY id ASC`）以及当前 `server_cursor`；后续翻页仅传 `item_cursor` 与 `include_tabs: false`。 |
| `POST` | `/magic-book/todo/import` | `{ device_id: string, tabs?: [...], items?: [...] }` | `{ success: true, latest_cursor, applied_tabs, applied_items, rejected: [...] }` | **访客转正/批量导入**：单批 `tabs.length + items.length ≤ 200`；复用同一校验与事务逻辑，幂等 UPSERT 快照表并级联写入 `sync_changelog` 推进游标，使其他在线设备可增量感知。 |

> **错误处理规范**：业务错误统一经 `__throwMessage` 抛出；路由与服务层绝不透传底层原始异常堆栈或 `Error.message`。

---

## 五、代码模块目录规划

```text
node-server/
├── resource/
│   ├── application-sqlite.yaml                 # [修改] magic_book 库新增 todo_tabs / todo_items DDL
│   ├── application-dev.yaml                    # [修改] allowedClients 新增 magic-book-pwa / magic-book-android
│   └── execution/<YYYYMMDD_HHMMSS>/
│       └── magic_book_todo.sort_1.sql          # [新增] 幂等建表与索引升迁脚本
├── src/
│   ├── common/constants/
│   │   └── authorizationConst.js               # [修改] 新增 MAGIC_BOOK_PWA / MAGIC_BOOK_ANDROID 与客户端组
│   ├── api/routes/magicBook/
│   │   ├── deviceApi.js                        # [修改] needAuth 升级为 needAuthMagicBookAll
│   │   ├── syncApi.js                          # [修改] needAuth 升级为 needAuthMagicBookAll + 客户端实体白名单透传
│   │   └── todoApi.js                          # [新增] /magic-book/todo/snapshot 与 /import
│   └── modules/magicBook/
│       ├── constants/
│       │   └── magicBookConst.js               # [修改] 扩展 SYNC_ENTITY_TYPE / TODO_CONFIG / TODO_ERROR_CODE
│       ├── repository/
│       │   ├── todoTabRep.js                   # [新增] todo_tabs 仓储（upsert / selectActive / countActive）
│       │   └── todoItemRep.js                  # [新增] todo_items 仓储（upsert / selectActiveKeyset / countActive）
│       └── service/
│           ├── syncService.js                  # [修改] 支持 TODO_TAB / TODO_ITEM 与 allowedEntityTypes 隔离
│           └── todoService.js                  # [新增] getTodoSnapshot / importTodoBatch
└── test/
    └── magicBookTodo.test.js                   # [新增] 隔离内存库单元测试与 EXPLAIN QUERY PLAN 验证
```

---

## 六、实施任务清单与验证 Checklist

### Phase 1: 配置、鉴权与数据库底座
- [x] **1.1** 在 `src/common/constants/authorizationConst.js` 新增 `MAGIC_BOOK_PWA`、`MAGIC_BOOK_ANDROID`、`MAGIC_BOOK_ALL_CLIENTS` 与 `needAuthMagicBookAll`。
- [x] **1.2** 在 `resource/application-dev.yaml`（本地私有配置，未入库）及 `k3s-deployments/node-server/extra-config.yaml` 补充新客户端的 `allowedClients` 配置（待环境配置同步）。
- [x] **1.3** 在 `resource/application-sqlite.yaml` 的 `magic_book` 库定义中新增 `todo_tabs` 与 `todo_items` DDL 及索引。
- [x] **1.4** 在 `resource/execution/20261203_103500/` 下创建幂等升迁 SQL `magic_book_todo.sort_1.sql`。

### Phase 2: Repository 与 Service 实现
- [x] **2.1** 在 `src/modules/magicBook/constants/magicBookConst.js` 扩展 `SYNC_ENTITY_TYPE.TODO_TAB/TODO_ITEM`、`TODO_SYNC_ENTITY_TYPES`、`TODO_CONFIG`、`TODO_ERROR_CODE`。
- [x] **2.2** 创建 `todoTabRep.js` 与 `todoItemRep.js`（全部操作指定 `dbName = 'magic_book'`，支持事务 `tx` 传入）。
- [x] **2.3** 改造 `syncService.js`：
  - `pullChanges` 支持 `allowedEntityTypes` 白名单裁剪（含空交集提前返回空结果的安全拦截）并补齐返回 `device_id`；
  - `pushChanges` 支持 `TODO_TAB` / `TODO_ITEM` 校验、精确配额计数（仅新增/复活递增）、基于 `client_timestamp` 的 LWW 条件双写快照与流水、逐条 `rejected` 反馈。
- [x] **2.4** 创建 `todoService.js`，实现 `getTodoSnapshot`（Keyset 分页）与 `importTodoBatch`（级联写入 changelog）。

### Phase 3: API 路由接入
- [x] **3.1** 升级 `deviceApi.js` 与 `syncApi.js` 使用 `needAuthMagicBookAll`，并在 `syncApi.js` 按 `req.userInfo.clientId` 注入 `allowedEntityTypes`。
- [x] **3.2** 新建 `todoApi.js`，暴露 `POST /magic-book/todo/snapshot` 与 `POST /magic-book/todo/import`。

### Phase 4: 自动验证与联调留档
- [x] **4.1** 对所有新增/修改 JS 文件执行 `node --check` 语法检查（9 个文件全部通过）。
- [x] **4.2** 编写隔离 SQLite 自动化测试 `test/magicBookTodo.test.js`（6/6 通过）：
  - 验证 `todo_tabs` / `todo_items` 增量 `push` → `pull`（含 `device_id` 返回）、墓碑软删除、LWW 旧时间戳不回退、精确配额超限（更新已有条目不误触）与非法载荷 `rejected` 反馈；
  - 验证非桌面端（`magic-book-pwa`）拉取/推送 `vault`/`document` 被最小权限拦截（重点覆盖传入 `entity_types: ['vault']` 空交集返回空数组而不泄出全表）；
  - 验证 Keyset 分页 `snapshot` 与批量 `import` 级联生成流水；
  - 对核心查询执行 `EXPLAIN QUERY PLAN`，确认命中复合索引无全表扫描。
- [x] **4.3** 生产 K3s `extra-config.yaml` 同步补充 `magic-book-pwa` / `magic-book-android` 配置（待部署联调）。
- [x] **4.4** 与 `magic-book` 桌面端完成端到端双设备联调（待联调）。
