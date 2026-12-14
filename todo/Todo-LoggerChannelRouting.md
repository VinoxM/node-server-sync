# `node-server` 多通道日志分流与按通道级别控制设计方案

> **文档状态**：已完成实施与本地自动化验证（Phase 1 ~ Phase 3 全部落地，16 项单测与真实配置快照体检全通过；待线上部署观察 `schedule.log` 与 `kubectl logs` 效果）  
> 本文档规划 `node-server` 日志子系统的多通道分流与分级控制改造方案：基于现有 `Tracer`（`AsyncLocalStorage`）上下文透传与单 `Worker` 异步落盘架构，将定时任务执行链路自动分流至独立日志文件（如 `schedule.log`），同时支持按通道独立配置**控制台级别**、**文件落盘级别**、**轮转配额**与 **`ERROR` 镜像策略**，并接入 `ContextSubscribe` 实现 K3s ConfigMap 与手动重载统一热更新。

---

## 一、背景与现存痛点

1. **高频定时任务刷屏并挤占主日志轮转窗口**
   - [`src/jobs/scheduleDispatcher.js`](../src/jobs/scheduleDispatcher.js) 在每次任务开始/结束各输出 1 行 `INFO` 日志；以 [`downloadSyncSchedule.js`](../src/jobs/schedule/downloadSyncSchedule.js)（每 1 分钟执行一次）为例，每天产生 2,880 行空转起止日志，外加执行期间触发的 SQL 调试日志。
   - [`src/core/logger/logger.js`](../src/core/logger/logger.js) 当前将落盘轮转写死为单文件 `1MB × 5`（`logger.log` ~ `logger.5.log`），高频任务日志会迅速把主业务与异常日志顶出 5MB 留存窗口。
2. **文件落盘未遵循日志级别过滤（隐藏缺陷）**
   - 在 [`LogHandler.#handleLog`](../src/core/logger/logger.js) 中，`this.#shouldPrint(level, message)` 仅过滤了控制台打印，`this.#logWorker.log(...)` 会无条件把所有级别（包括 `DEBUG`）写入磁盘文件；单纯将日志降级为 `__log.debug` 无法减少文件膨胀。
3. **K3s 热重载未同步刷新日志级别**
   - [`src/core/context/k8sContext.js`](../src/core/context/k8sContext.js) 收到 ConfigMap `CONFIG_UPDATED` 后仅调用 `refreshContext()` 通知 `ContextSubscribe` 订阅者，不会调用 [`src/support.js`](../src/support.js) 中的 `reloadApplicationContext()`，导致线上热改 `logger.level` 无法实时生效。
4. **`Tracer.runWithPrefix` 返回值遗漏（顺手修复）**
   - [`src/core/infra/tracer.js`](../src/core/infra/tracer.js) 中 `runWithPrefix` 调用 `Tracer.run({ traceId }, fn)` 时漏写 `return`，导致 [`ScheduleJob.execute()`](../src/jobs/scheduleDispatcher.js) 的 `return Tracer.runWithPrefix(...)` 实际返回 `undefined`。

---

## 二、设计目标与核心原则

1. **业务代码零侵入，拒绝多套全局 `__xxx_log`**：不新增 `__job_log`，继续统一使用 `__log`。依靠 `Tracer`（`AsyncLocalStorage`）全链路透传 `logChannel`，使同一业务 Service 或 SQLite 查询在 HTTP 请求下自动进 `logger.log`，在定时任务下自动进 `schedule.log`，整条 `JOB_xxx` 调用链保持完整不割裂。
2. **单 `Worker` 多通道，零额外线程开销**：在现有 [`logWorker.js`](../src/core/logger/logWorker.js) 内维护 `Map<channel, AdvancedLogger>`，不额外创建 `worker_threads` 线程。
3. **控制台与文件级别解耦，且支持按通道独立配置**：解决「开发/线上 `stdout` 防刷屏，同时文件保留完整轨迹」以及「定向对单一通道开启 `debug` 不冲垮主日志」两类真实运维场景。
4. **100% 向下兼容与三层默认继承**：既有 `logger.level` / `logger.savePath` 配置一行不改即可正常运行；所有新增配置均可选并有合理默认值。
5. **不漏看线上异常**：非主通道（如 `schedule`）产生的 `ERROR` 日志默认镜像一份至主通道 `default`（`logger.log`），值守只盯主日志也能第一时间发现定时任务故障。
6. **热更新边界清晰**：级别与镜像开关通过 `ContextSubscribe` 支持 K3s ConfigMap 与手动重载双路径热生效；落盘路径、文件名与轮转配额在启动期固定。

---

## 三、详细架构设计

### 3.1 日志路由与分流总览

```mermaid
flowchart TD
    Call["业务 / 调度器 / SQL 调用 __log.<level>(...)"] --> Store["读取 Tracer.getStore() & traceId"]
    Store --> Route["解析 logChannel\n(store.logChannel -> JOB_前缀兜底 schedule -> default)"]
    Route --> ConsoleCheck{"控制台级别校验\nresolveLevel(channel, 'console')"}
    ConsoleCheck -->|放行| Stdout["LOGGER_LEVEL_PRINTER 输出到控制台"]
    ConsoleCheck -->|过滤| FileCheck
    Stdout --> FileCheck{"文件级别校验\nresolveLevel(channel, 'file')"}
    FileCheck -->|放行| WorkerPost["LogWorker.log(channel, level, msg, ts, traceId)"]
    FileCheck -->|过滤| MirrorCheck
    WorkerPost --> MirrorCheck{"是否 ERROR 镜像?\n(channel != 'default' && level == ERROR && mirrorError)"}
    MirrorCheck -->|是| MirrorPost["额外向 default 通道写一份镜像日志"]
    MirrorCheck -->|否| Done["执行 afterPrint 钩子并结束"]
    MirrorPost --> Done
```

---

### 3.2 `Tracer` 上下文通道扩展（`src/core/infra/tracer.js`）

- 约定 `Tracer` store 扩展字段：`logChannel?: string`（默认 `'default'`）。
- 增强 `Tracer.runWithPrefix`：
  ```javascript
  /**
   * 生成指定前缀的 TraceId 并绑定至上下文中运行函数
   * @template T
   * @param {string} prefix - Trace 前缀
   * @param {() => T} fn - 待运行的函数
   * @param {Record<string, any>} [extra={}] - 附加到追踪上下文的扩展字段（如 { logChannel: 'schedule' }）
   * @returns {T}
   */
  runWithPrefix: (prefix, fn, extra = {}) => {
      const traceId = Tracer.generateTraceId(prefix);
      return Tracer.run({ ...extra, traceId }, fn);
  }
  ```
- 新增便捷只读方法 `Tracer.getLogChannel()`：
  ```javascript
  getLogChannel: () => storage.getStore()?.logChannel || null
  ```
- 既有透传兼容性：
  - [`libSqlDB.js`](../src/core/database/libSqlDB.js) / [`sqliteDB.js`](../src/core/database/sqliteDB.js) 透传整个 `Tracer.getStore()` 对象，定时任务触发的 SQL 日志会自动继承 `logChannel: 'schedule'`。
  - [`ContextSubscribe.onRefresh()`](../src/core/context/subscribe.js) 与配置加载使用 `Tracer.runClearly(...)`，上下文清空后自动回归 `'default'` 通道。
  - [`rssEpisodeService.js`](../src/modules/anime/service/rss/rssEpisodeService.js) 与 [`mediaTaskService.js`](../src/modules/media/service/mediaTaskService.js) 异步队列透传入队时的 `store`，因此由定时任务触发的异步处理链路也会完整归入 `schedule.log`（若未来希望归回主日志，仅需入队时显式覆盖 `logChannel: 'default'`）。

---

### 3.3 配置模型与三层继承规则

#### 1. YAML 配置结构（全部新增字段均为可选）

```yaml
logger:
  level: info                    # 全局默认级别（完全兼容既有配置）
  fileLevel: debug               # 线上文件落盘默认 debug，保留 SQL 日志便于定位问题
  savePath: "@/log"
  # consoleLevel: info           # 可选：全局控制台输出级别（默认继承 level）
  # maxFileSize: 1 * 1024 * 1024 # 可选：默认单文件轮转上限（bytes，支持 mathjs 表达式，默认 1MB）
  # maxFiles: 5                  # 可选：默认最大历史轮转份数（默认 5）
  channels:
    default:                     # 可选：主通道自定义配额/级别（不配则全走全局默认）
      fileName: logger.log
      maxFileSize: 2 * 1024 * 1024
      maxFiles: 5
    schedule:                    # 定时任务执行通道
      fileName: schedule.log     # 可选，默认 <channel>.log
      consoleLevel: warn         # 控制台仅输出 warn/error，避免高频任务刷屏 stdout（支持 off 彻底关闭）
      fileLevel: debug           # schedule.log 保留 debug 轨迹与 SQL 方便排查
      maxFileSize: 1 * 1024 * 1024
      maxFiles: 3
      mirrorError: true          # 非 default 通道 ERROR 是否镜像一份至 default (logger.log)，默认 true
```

#### 2. 级别解析优先级（三层继承）

允许级别值：`off` | `error` | `warn` | `info` | `debug`（注：`off` 仅用于抑制常规级别日志的控制台或文件输出，不挂载 `__log.off()` 方法；`ORIGIN` / `LOG` 级别仅在 `threshold === 'off'` 时被抑制，其他情况下保持高于 `ERROR` 的放行语义）。

| 输出目标 | 解析优先级（从高到低） |
| :--- | :--- |
| **控制台 (`console`)** | `channels.<ch>.consoleLevel` → `channels.<ch>.level` → `logger.consoleLevel` → `logger.level` → `'info'` |
| **文件 (`file`)** | `channels.<ch>.fileLevel` → `channels.<ch>.level` → `logger.fileLevel` → `logger.level` → `'info'` |

#### 3. 热更新边界与 `coreSchema.js` 注册规范

在 [`src/common/config/schemas/coreSchema.js`](../src/common/config/schemas/coreSchema.js) 同步补充字段声明，确保 `configAuditService` 体检 `0 errors / 0 unknown keys`：

| 配置键 | 类型 | 默认值 | 热更新 (`hotReload`) | 说明 |
| :--- | :--- | :--- | :---: | :--- |
| `logger.level` | `enum(off\|error\|warn\|info\|debug)` | `'info'` | `true` | 全局默认日志级别（同步改为 `hotReload: true`） |
| `logger.consoleLevel` | `enum(off\|error\|warn\|info\|debug)` | 继承 `level` | `true` | 全局默认控制台输出级别 |
| `logger.fileLevel` | `enum(off\|error\|warn\|info\|debug)` | 继承 `level` | `true` | 全局默认文件落盘级别 |
| `logger.savePath` | `string` | — | `false` | 日志文件根目录 |
| `logger.maxFileSize` | `number \| mathExpr` (`evaluator: true`) | `1048576` (1MB) | `false` | 单文件轮转体积上限（字节） |
| `logger.maxFiles` | `integer >= 1` | `5` | `false` | 单个通道最大历史轮转文件数 |
| `logger.channels` | `Record<channel, ChannelConfig>` (`dynamicChildren: true`) | `{}` | `true`（仅级别与镜像开关） | 按通道覆写日志策略，通过 `dynamicChildShape` 严格校验子键 |
| └ `*.fileName` | `string` | `default: logger.log`，其余 `<ch>.log` | `false` | 通道目标文件名（禁止路径分隔符 `..` / `/` / `\`） |
| └ `*.level` | `enum(off\|error\|warn\|info\|debug)` | 继承全局 | `true` | 该通道默认级别（同时作为 console/file 兜底） |
| └ `*.consoleLevel` | `enum(off\|error\|warn\|info\|debug)` | 继承 `*.level` / 全局 | `true` | 该通道控制台输出级别 |
| └ `*.fileLevel` | `enum(off\|error\|warn\|info\|debug)` | 继承 `*.level` / 全局 | `true` | 该通道文件落盘级别 |
| └ `*.maxFileSize` | `number \| mathExpr` (`evaluator: true`) | 继承 `logger.maxFileSize` | `false` | 该通道单文件轮转上限（字节） |
| └ `*.maxFiles` | `integer >= 1` | 继承 `logger.maxFiles` | `false` | 该通道最大轮转份数 |
| └ `*.mirrorError` | `boolean` | `true` | `true` | 非 `default` 通道的 `ERROR` 日志是否镜像写入 `default` 通道 |

> 实施完成后需执行 `npm run gen:config-doc` 同步更新 [`docs/CONFIG_REFERENCE.md`](../docs/CONFIG_REFERENCE.md)。

---

### 3.4 `LogHandler` 与热更新订阅改造（`src/core/logger/logger.js` & `index.js`）

1. **通道判定 `#resolveChannel(traceId)`**：
   - 优先读取 `Tracer.getLogChannel()`；
   - 若为空且 `traceId` 以 `'JOB_'` 开头，兜底归入 `'schedule'`；
   - 否则归入 `'default'`；
   - 非法通道名（不匹配 `/^[a-zA-Z0-9_-]{1,32}$/`）安全回退到 `'default'`。
2. **双目标过滤**：
   - `#shouldPrint(channel, level, message)` → 按 `console` 解析后的阈值判断；
   - `#shouldWriteFile(channel, level, message)` → 按 `file` 解析后的阈值判断；
   - 修复原实现中 `#logWorker.log()` 绕过级别检查的缺陷。
3. **`ERROR` 镜像机制**：
   - 当满足 `channel !== 'default'`、`level === LOGGER_LEVEL.ERROR`、通道配置 `mirrorError !== false` 且 `default` 通道文件级别允许 `ERROR` 时：
   - 除写入当前 `channel` 文件外，额外向 `default` 通道写入一条镜像记录（消息前缀附带 `[Channel:${channel}]` 或保持原消息体 + 原 `traceId`，不在控制台重复打印，避免终端出现双份报错）。
4. **配置更新与 `ContextSubscribe` 集成**：
   - `LogHandler.applyConfig(loggerConfig, ignorePrint = false)`：解析并原子替换运行期内存规则（`level`、`consoleLevel`、`fileLevel`、`channels`）；
   - 保留 `setLoggerLevel(level)` 兼容既有调用；
   - 在 [`src/core/logger/index.js`](../src/core/logger/index.js) 导出：
     - `setupLoggerConfig(loggerConfig)`：更新级别与通道规则；
     - `setupLoggerWorker(savePath, workerConfig)`：向 Worker 传入全局默认配额与各通道文件定义；
     - `subscribeLoggerConfig()`：创建 `ContextSubscribe('Logger', () => setupLoggerConfig(__env.get('logger', {})))`，在 [`src/support.js`](../src/support.js) 完成 `__env` 挂载后注册，使 **K3s ConfigMap 热更新** 与 **手动 `reloadApplicationContext()`** 自动同步生效。
   - 防噪音保护：`applyConfig` 仅在配置确实发生变化时输出一次摘要日志，避免热重载期间循环或冗余打印。

---

### 3.5 单 `Worker` 多通道落盘引擎（`src/core/logger/logWorker.js`）

1. **内部结构升级**：
   - 保持 `AdvancedLogger` 职责单一（管理单个日志文件的缓冲区、定时刷盘、体积检查与滚动轮转），仅将其配置项透传清晰化；
   - 新增 `ChannelLoggerManager`：
     - 持有 `defaultOptions`（`basePath`, `maxFileSize`, `maxFiles`, `flushInterval`, `stdMaxLen`）；
     - 持有 `channelConfigs`（启动时由 `workerData.channels` 传入的预置配置）；
     - 持有 `#loggers = new Map()`（`channel -> AdvancedLogger`）；
     - **按需懒创建**：首次收到某 `channel` 的日志时再实例化对应的 `AdvancedLogger` 并写入 `Started` 分隔线（避免未启用的通道生成空文件；`default` 通道在收到 `initialized` 时创建）；
     - **文件名安全校验**：确保最终落盘文件名仅在 `basePath` 根目录内（`path.basename` 校验 + 拒绝 `..`），防止异常配置造成路径穿越。
2. **消息协议扩展（向后兼容）**：
   - `log`：`{ channel = 'default', message, level, timestamp, traceId }`；
   - `flush`：遍历所有活跃 `AdvancedLogger` 并行/顺序刷盘；
   - `close`：向所有已活跃通道写入 `Stopped` 标记、停止定时器并全部刷盘后响应 `closed`；
   - `stats`：返回汇总统计及 `channels: Record<channel, stats>`，便于后续运维诊断。
   - `rotate` 通知事件附带 `channel` 字段，控制台轮转提示更清晰。

---

### 3.6 定时任务调度器接入（`src/jobs/scheduleDispatcher.js`）

1. **上下文通道绑定**：
   - `ScheduleJob.execute()`（第 343 行）改为：
     ```javascript
     return Tracer.runWithPrefix(tracePrefix, async () => {
         ...
     }, { logChannel: 'schedule' });
     ```
   - `ScheduleJob.#runAttempt()` 递归重试分支（第 419 行）同步改为：
     ```javascript
     await Tracer.runWithPrefix(this.#generateTracePrefix(), () => {
         return this.#runAttempt(attempt + 1, signal);
     }, { logChannel: 'schedule' });
     ```
2. **调度管理日志保留在主日志**：
   - `Job Registered`、`Updating Job`、`Job Cancelled`、`Job Plan Cancelled`、`Job Plan Resumed`、`Job Manual Triggered`、`Graceful shutdown` 均在 `JOB_` 上下文之外执行，自动归属 `default`（`logger.log`）。
3. **手动触发日志语义优化（轻量增强）**：
   - `ScheduleJob.execute(isManual)` 与 `#runAttempt(..., isManual)`：当 `isManual === true` 时无视 `this.#ignoreOutput`，保证人工手动触发任务时始终能在 `schedule.log` 看到本次执行的开始、完成与耗时。

---

## 四、涉及文件清单

| 文件路径 | 变更类型 | 说明 |
| :--- | :---: | :--- |
| [`src/core/infra/tracer.js`](../src/core/infra/tracer.js) | 修改 | `runWithPrefix` 支持 `extra` 扩展上下文并补齐 `return`；新增 `getLogChannel()` |
| [`src/core/logger/logWorker.js`](../src/core/logger/logWorker.js) | 修改 | 新增 `ChannelLoggerManager`，实现单 Worker 多通道懒创建、独立配额轮转与统一优雅刷盘 |
| [`src/core/logger/logger.js`](../src/core/logger/logger.js) | 修改 | 实现通道路由、console/file 双目标独立分级过滤、三层配置继承、`ERROR` 镜像与 `applyConfig()` |
| [`src/core/logger/index.js`](../src/core/logger/index.js) | 修改 | 导出 `setupLoggerConfig()`、`subscribeLoggerConfig()`，扩展 `setupLoggerWorker()` 参数 |
| [`src/support.js`](../src/support.js) | 修改 | 接入 `setupLoggerConfig`、向 `setupLoggerWorker` 透传完整 `logger` 配置并注册 `subscribeLoggerConfig()` |
| [`src/jobs/scheduleDispatcher.js`](../src/jobs/scheduleDispatcher.js) | 修改 | 执行与重试时绑定 `{ logChannel: 'schedule' }`；手动触发无视 `ignoreOutput` |
| [`src/jobs/schedule/downloadSyncSchedule.js`](../src/jobs/schedule/downloadSyncSchedule.js) | 修改 | 开启 `ignoreOutput: true`，减少每分钟空转起止日志噪音 |
| [`src/common/config/schemas/coreSchema.js`](../src/common/config/schemas/coreSchema.js) | 修改 | 补齐 `logger.consoleLevel` / `fileLevel` / `maxFileSize` / `maxFiles` / `channels` 校验与元数据，`logger.level` 改为 `hotReload: true` |
| [`resource/application-main.yaml`](../resource/application-main.yaml) / [`application-dev.yaml`](../resource/application-dev.yaml) | 修改 | 线上配置 `logger.fileLevel: debug` 及 `channels.schedule`（`consoleLevel: warn` / `fileLevel: debug`）；开发环境配置 `channels.schedule`（`consoleLevel: info` / `fileLevel: debug`） |
| [`docs/CONFIG_REFERENCE.md`](../docs/CONFIG_REFERENCE.md) | 自动生成 | 运行 `npm run gen:config-doc` 同步更新配置参考文档 |
| `test/loggerChannelRouting.test.js` | 新增 | 隔离临时目录单元测试：覆盖分流、双目标级别过滤、三层继承、`ERROR` 镜像、热更新、独立轮转与优雅关停 |

---

## 五、分阶段实施与验证 Checklist

### Phase 1: `Tracer` 与单 Worker 多通道日志底座
- [x] **1.1** 更新 `src/core/infra/tracer.js`：`runWithPrefix` 补齐 `return` 并支持 `extra` 参数，新增 `getLogChannel()`。
- [x] **1.2** 改造 `src/core/logger/logWorker.js`：引入 `ChannelLoggerManager` 管理 `Map<channel, AdvancedLogger>`，支持按通道独立 `fileName / maxFileSize / maxFiles`、安全文件名校验、按需懒创建与 `flush / close / stats` 全通道聚合。
- [x] **1.3** 改造 `src/core/logger/logger.js` 与 `src/core/logger/index.js`：实现三层级别继承、console/file 双目标过滤（修复落盘不过滤缺陷）、`off` 抑制、`ERROR` 镜像写入主通道与 `ContextSubscribe` 热更新订阅。
- [x] **1.4** 更新 `src/support.js`：启动时透传 `logger` 完整配置并注册 `subscribeLoggerConfig()`，兼容 `reloadApplicationContext()` 与 K3s ConfigMap 热重载。

### Phase 2: 定时任务接入、配置注册表与文档同步
- [x] **2.1** 更新 `src/jobs/scheduleDispatcher.js` 与 `src/jobs/schedule/downloadSyncSchedule.js`：为 `execute()` 与 `#runAttempt()` 重试绑定 `{ logChannel: 'schedule' }`，放开手动触发时的 `ignoreOutput` 限制，并为 `downloadSync` 开启 `ignoreOutput: true`。
- [x] **2.2** 更新 `src/common/config/schemas/coreSchema.js`：注册 `logger` 新增字段（支持 `off` 级别）与 `logger.channels` 动态子键校验。
- [x] **2.3** 更新 `resource/application-main.yaml`（`fileLevel: debug` + `channels.schedule`）与 `resource/application-dev.yaml`（`channels.schedule`），并运行 `npm run gen:config-doc` 更新 `docs/CONFIG_REFERENCE.md`。

### Phase 3: 自动化验证与线上观察
- [x] **3.1** 对全部改动文件执行 `node --check` 语法检查通过。
- [x] **3.2** 新增并运行 `test/loggerChannelRouting.test.js`（8 项用例全部通过：分文件落盘、console/file 独立过滤与 `off`、三层继承、`ERROR` 镜像、热更新、独立轮转、路径穿越防护、`Schedule` 通道绑定与手动触发放行、`configRegistry` 通道校验）。
- [x] **3.3** 运行 `test/configRegistry.test.js` 与 `test/opsMcp.test.js` 全部通过（本地 dev 与 K3s 生产合并 YAML 快照均 `0 errors / 0 unknown keys`，`docs/CONFIG_REFERENCE.md` 同步一致）。
- [ ] **3.4** 线上部署后观察 `/data/log/logger.log` 与 `/data/log/schedule.log` 实际分流、SQL 调试记录及 `kubectl logs` 降噪效果。

---

## 六、已确认决策

1. **线上与开发环境默认配置**：
   - 线上（`application-main.yaml`）：全局 `logger.level: info`、`logger.fileLevel: debug`（保留 SQL 日志便于排障）；`channels.schedule` 设为 `consoleLevel: warn`、`fileLevel: debug`、`maxFileSize: 1 * 1024 * 1024`、`maxFiles: 3`、`mirrorError: true`。
   - 开发环境（`application-dev.yaml`）：保持全局 `logger.level: debug`，`channels.schedule` 设为 `consoleLevel: info`、`fileLevel: debug`。
2. **`downloadSyncSchedule.js` 静默策略**：开启 `ignoreOutput: true`，避免每分钟空转产生起止噪音；手动触发（`isManual === true`）、有实际处理日志与报错均正常输出至 `schedule.log`（`ERROR` 同时镜像至主日志）。
3. **支持 `off` 级别**：`level` / `consoleLevel` / `fileLevel` 均支持 `'off'`，可单独关闭指定通道的控制台或文件输出。
