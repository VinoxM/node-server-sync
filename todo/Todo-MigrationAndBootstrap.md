# `node-server` 版本化 JS 迁移扩展与启动生命周期分层设计方案

> 本文档定义 `node-server` 启动入口 [`src/application.js`](../src/application.js) 与迁移引擎 [`src/modules/migrations/migrationsService.js`](../src/modules/migrations/migrationsService.js) 的架构演进方案：
> 1. 扩展 `migrationsService.js` 原生支持 **`.js` 代码级迁移脚本**，并与 `.sql` 脚本统一按 `(批次时间戳, sort_N)` 严格保序执行、共用备份回滚与 `execution.db -> migrations` 台账；
> 2. 明确划分 **「一次性版本迁移」** 与 **「每次启动幂等引导 (Bootstrap)」**，收口启动编排，防止 `application.js` 随业务演进不断膨胀。

---

## 一、背景与问题分析

1. **现有迁移引擎仅支持单库 `.sql`**：[`migrationsService.js`](../src/modules/migrations/migrationsService.js) 已经具备成熟的自动扫描、防重台账、物理备份与失败回滚能力，但无法处理：
   - **跨库数据迁移**（如从 `magic_book.db -> sync_devices` 迁移存量设备到 `account.db -> user_devices`）；
   - **需读取运行配置 / 需 JS 逻辑推断字段的数据回填**（如根据 `platform` 推断 `client_id`）。
2. **启动文件膨胀风险**：如果把这类一次性迁移不断以 `await migrateXxx()` 的形式塞进 [`src/application.js`](../src/application.js)：
   - `application.js` 会持续堆叠各业务模块 import；
   - 本只需执行一次的迁移会在**每次服务重启时反复空跑**；
   - 无法与 `.sql` DDL 脚本形成严格的执行先后约束（例如必须先跑 `sort_1.sql` 建表，再跑 `sort_2.js` 迁数据）。
3. **跨批次顺序隐患**：当前 `lookupExecutable()` 按 `dbName` 分组后仅按 `sort` 排序，未将目录时间戳（如 `20261207_104500` vs `20261208_100000`）纳入主排序键；且前序迁移失败后缺少同批阻断语义。

---

## 二、核心设计：一次性迁移 vs 启动引导

| 维度 | 一次性版本迁移 (`Migrations`) | 每次启动幂等引导 (`Bootstrap`) |
| :--- | :--- | :--- |
| **执行频率** | 仅成功执行 **1 次**（记录于 `execution.db -> migrations`） | **每次启动**都会执行（必须幂等） |
| **存放位置** | `resource/execution/<YYYYMMDD_HHMMSS>/*.sql` 与 `*.js` | 统一收口至 `src/bootstrap/index.js`（由各模块导出） |
| **典型场景** | 建表/改表 DDL、跨库存量数据迁移、历史脏数据清洗 | 响应 ConfigMap 动态变更（如 `bootstrapAccountRoles` 同步 `auth.adminUsers`）、重建内存索引/队列、初始化第三方客户端 |
| **失败策略** | 自动从物理备份快照回滚目标库，记录 `failed_reason` 并阻断同批后续迁移 | 按模块关键级别抛错中止启动或打印告警 |
| **对 `application.js` 的影响** | **零修改**（永远仅调用 `await doMigrations()`） | `application.js` 仅调用阶段编排函数，不直接耦合具体业务方法 |

---

## 三、迁移引擎升级设计 (`migrationsService.js`)

> **无需修改 `execution.db -> migrations` 表结构**，100% 复用现有 [`migrationsRep.js`](../src/modules/migrations/migrationsRep.js)。

### 1. 脚本命名规范与全局保序规则
在 `resource/execution/<YYYYMMDD_HHMMSS>/` 下同时支持 `.sql` 与 `.js`：

```text
resource/execution/20261208_100000/
├── account_user_devices.sort_1.sql          # DDL：在 account.db 建 user_devices 表
└── account_migrate_sync_devices.sort_2.js   # 数据迁移：读 magic_book.db -> 写 account.db
```

- **命名规则**：
  - SQL 脚本：`{dbName}_{description}.sort_{N}.sql`
  - JS 脚本：`{scope}_{description}.sort_{N}.js`（`scope` 可为目标库名或模块名，实际备份库以脚本导出的 `dbs` 为准）
- **全局排序键**（彻底解决跨批次与 `.sql`/`.js` 混排顺序问题）：
  1. `batchDir`（相对路径父目录名，按字典序即时间正序，如 `20261207_104500` < `20261208_100000`）；
  2. `sort`（数字正序：`1` < `2` < `10`）；
  3. `fileName`（同批同 `sort` 兜底字典序）。
- **同批合并优化与失败阻断**：
  - 同一 `(batchDir, dbName)` 下**连续相邻的 `.sql` 脚本**合并进同一次备份 + 事务执行（保持原有原子性）；
  - `.js` 脚本在其精确 `(batchDir, sort)` 位置独立执行；
  - 若同一 `batchDir` 中某个前置脚本失败（如 `sort_1.sql` 建表失败），**自动跳过同批后续依赖脚本**（如 `sort_2.js`），避免级联报错污染台账。

### 2. JS 迁移脚本标准契约
由于 `node-server` 的 `package.json` 已声明 `"type": "module"`，`resource/execution/` 下的 `.js` 脚本可直接通过 `import(pathToFileURL(fullPath).href)` 动态加载（ESM），并由引擎注入上下文，避免迁移脚本写脆弱的跨目录相对路径：

```js
/**
 * 示例：resource/execution/20261208_100000/account_migrate_sync_devices.sort_2.js
 */
export default {
  /**
   * 声明本次迁移会写入的 SQLite 数据库名称数组。
   * 引擎会在执行 up() 前自动对这些库做物理快照备份；
   * 若 up() 抛出异常，引擎自动关闭连接并从快照回滚全部目标库；
   * 若只读或无需备份可传 []。
   */
  dbs: ['account'],

  /**
   * 迁移执行入口（建议逻辑本身也保持幂等，如 INSERT OR IGNORE）
   * @param {{
   *   sqliteDB: typeof __sqliteDB,
   *   env: typeof __env,
   *   log: typeof __log
   * }} ctx
   */
  async up({ sqliteDB, env, log }) {
    // 跨库读取 magic_book.db -> 写入 account.db
  }
};
```

### 3. `.js` 迁移执行生命周期
1. **防重校验**：通过 `migrationsRep.selectExists(relativeFileName)` 检查是否已成功执行过（已成功则跳过）。
2. **模块加载与校验**：`const mod = (await import(pathToFileURL(fullPath).href))?.default`，校验 `typeof mod?.up === 'function'`；读取源码文本用于台账归档 (`file_content`)。
3. **多库物理备份**：遍历去重后的 `mod.dbs`（过滤不存在的物理文件，避免首次建库场景报错），依次 `close(db) -> backupDatabase(db) -> reconnect(db)`。
4. **执行 `up(ctx)`**：
   - **成功**：记录 `migrationsRep.insertOne(fileName, fileContent, null, backupFileNames)`，并清理临时备份文件；
   - **失败**：记录 `migrationsRep.insertOne(fileName, fileContent, err.stack || err.message, backupFileNames)`，依次将已备份的库 `close -> restoreBackupDatabase -> reconnect` 完成物理回滚，并标记当前 `batchDir` 失败以阻断后续依赖脚本。
5. **纯函数可测性**：将路径扫描、文件名解析、`batchDir + sort` 排序及相邻 SQL 分组抽为纯函数（如 `src/modules/migrations/migrationPlanner.js`），便于独立编写 Node 单元测试覆盖各种排序与边界场景。

---

## 四、启动生命周期收口设计 (`src/bootstrap/index.js`)

将 [`src/application.js`](../src/application.js) 中的具体模块初始化拆分为清晰的两阶段引导编排文件 `src/bootstrap/index.js`：

```js
// src/bootstrap/index.js
import { bootstrapAccountRoles } from '#modules/account/service/accountService.js';
import { initializeAuthTokenStore } from '#modules/authorization/authorizationService.js';
import { initializeMinioRetry } from '#modules/media/service/minio/mediaMinioRetryStore.js';
import { aria2SocketInitialize } from '#core/instance/aria2Socket.js';
import { registerAria2TaskListeners } from '#modules/media/service/mediaTaskService.js';
import { ipBlocker } from '#core/instance/ipBlocker.js';
import { tokenBucket } from '#core/instance/tokenBucket.js';
import { sseInitialize } from '#modules/socket/sseStorage.js';
import { initializeMinioClient } from '#core/instance/minioClient.js';

/** HTTP 服务启动前：配置引导、鉴权存储恢复、重试队列加载 */
export async function runPreServerBootstraps() {
  await bootstrapAccountRoles();
  initializeAuthTokenStore();
  await initializeMinioRetry();
}

/** HTTP 服务启动后：长连接监听、限流守护、SSE、外部存储客户端 */
export async function runPostServerBootstraps() {
  aria2SocketInitialize();
  registerAria2TaskListeners();
  ipBlocker.start();
  tokenBucket.start();
  await sseInitialize();
  initializeMinioClient();
}
```

改造后的 [`src/application.js`](../src/application.js) 永久保持精简（< 20 行），只呈现宏观启动顺序：

```js
async function start() {
  await doMigrations();              // 1. 一次性版本迁移 (.sql + .js)
  await runPreServerBootstraps();    // 2. 启动前幂等引导与状态恢复
  await startServer();               // 3. 启动 HTTP / MCP / WebSocket 服务
  await runPostServerBootstraps();   // 4. 启动后外设监听与限流器
  await startSchedule();             // 5. 启动定时任务调度器
}
```

---

## 五、实施计划与验收 Checklist

### Phase 1: 迁移规划器与 `.js` 迁移支持
- [x] **1.1** 新增 `src/modules/migrations/migrationPlanner.js`：实现 `.sql` / `.js` 文件名解析、`batchDir` + `sort` 稳定全局排序、同批同库连续 `.sql` 合并分组。
- [x] **1.2** 改造 `src/modules/migrations/migrationsService.js`：接入 `migrationPlanner.js`，支持 `.js` 动态加载执行、多库快照备份与失败回滚、同批失败阻断及 `execution.db` 台账记录。
- [x] **1.3** 为 `migrationPlanner.js` 与 `.js` 迁移执行流程编写单元测试（`test/migrations.test.js`，4/4 通过）。

### Phase 2: 启动引导收口
- [x] **2.1** 新增 `src/bootstrap/index.js` 收口 `runPreServerBootstraps()` 与 `runPostServerBootstraps()`。
- [x] **2.2** 精简 `src/application.js`，保持启动主链路清晰无杂项迁移函数。

### Phase 3: 首个实战落地验证
- [x] **3.1** 在 [`Todo-UnifiedDeviceAuth.md`](./Todo-UnifiedDeviceAuth.md) 实施时，将 `sync_devices` → `user_devices` 存量迁移作为首个 `*.sort_2.js` 迁移脚本落地并通过单元测试验证（`application.js` 零改动）。
