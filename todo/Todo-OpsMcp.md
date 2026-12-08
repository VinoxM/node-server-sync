# `ops` 运维监控与调度 MCP 服务设计方案 (`node-server`)

> 本文档为 `node-server` 接入第二个标准 MCP 业务模块——**`ops`（定时任务调度 `schedule` + 存储容量监控 `summary` + 系统告警历史 `notification`）**的完整契约、安全模型与实施清单。  
> 依赖底座文档：  
> - MCP 通用平台与聚合网关：[`todo/Todo-McpPlatform.md`](./Todo-McpPlatform.md)  
> - Code-First 多角色 RBAC 体系：[`todo/Todo-AccountRoleAuth.md`](./Todo-AccountRoleAuth.md)  
> - Notification 常量化与告警根因增强：[`todo/Todo-NotificationObservability.md`](./Todo-NotificationObservability.md)

---

## 一、设计目标与核心原则

1. **一站式 AI 运维巡检闭环**：
   - 将日常自托管最高频的三类运维能力收敛至统一模块 `ops`：
     - **定时任务调度（`schedule`）**：查运行快照/失败统计、手动触发、暂停/恢复/中止单次执行；
     - **系统通知与告警（`notification`）**：按领域事件、级别（`warn`/`error`）、`traceId`、时间窗口倒序排查告警根因；
     - **存储容量快照（`storage`）**：查看最新 MinIO 客户端与桶容量（自动附带人类可读容量如 `1.42 TB`）及手动触发汇总统计；
   - 额外提供高语义聚合只读工具 **`get_health_overview`**，一句“巡检一下后端状态”只需 **1 次 Tool Call** 即可同时汇总调度异常、近期告警与存储快照。
2. **三层纵深安全隔离（全量复用已有底座，零侵入改造）**：
   - **网络层**：声明 `allowCIDR: allowLanCIDR` —— 独立端点 `/mcp/ops` 与聚合网关 `/mcp` 均自动阻断公网访问（公网连 `/mcp` 时所有 `ops_*` 工具完全不可见）；
   - **身份与角色层**：全部 `ops:*` 权限点在 [`permissionConst.js`](../src/modules/account/constants/permissionConst.js) 中已声明为仅 `NEED_AUTH_CLIENT.MANAGE` 且持有对应 RBAC 权限的 `admin` 用户可签发；运行期 `verifyApiToken` 自动执行 `token.scopes ∩ user.effectivePermissions`，用户一旦被移除 `admin` 角色即时失去访问权；
   - **最小权限与可见性隔离**：模块开启 `hideUnauthorized: true`，并按**任一 `ops:*:read` 准入（OR 语义）+ 单工具精确 Scope 校验**设计：
     - 仅含 `todo:*` 的 PAT 访问 `/mcp/ops` 直接返回 `403`，在 `/mcp` 中完全看不到 `ops_*`；
     - 仅含 `ops:notification:read` 的只读 PAT 可正常接入，且只看得到通知相关只读工具，绝不暴露定时任务写操作与存储触发工具。
3. **写操作安全护栏**：
   - `trigger_job` / `control_job` 先校验目标 `job_name`（兼容 `scheduleKey` 与 `jobName`）是否存在，不存在时返回当前可用任务列表供 Agent 自纠；
   - `trigger_storage_summary` 内置进程内防重入锁，避免 Agent 重复调用引发并发全库扫桶；
   - 不暴露 `reloadJobs`（重载全局配置脚本）等超高风险全局变更接口。

---

## 二、模块声明与双端点挂载

新建 [`src/api/mcp/opsMcp.js`](../src/api/mcp/opsMcp.js)（通过 `defineMcpModule` 声明，由 `src/api/index.js` 自动扫描注册，无需手写路由或传输样板）：

| 配置项 | 值 | 说明 |
| :--- | :--- | :--- |
| `name` | `'node-server-ops'` | MCP Server 名称 |
| `endpoint` | `'ops'` | 独立端点路径 `/mcp/ops` |
| `namespace` | `'ops'` | 聚合网关 `/mcp` 前缀（工具名为 `ops_get_health_overview`、`ops_list_jobs` 等） |
| `realm` | `'node-server-ops'` | `WWW-Authenticate` realm |
| `allowCIDR` | `allowLanCIDR` | 独立端点与聚合网关均仅放行局域网/Tailscale 内网访问 |
| `includeInGateway` | `true` | 内网管理员接入 `/mcp` 自动聚合；公网或无 `ops` 权限自动排除 |
| `hideUnauthorized` | `true` | 独立端点与聚合网关均隐藏无权调用的工具/资源/提示词 |
| `auth.strategies` | `['pat']` | 复用标准 PAT + RBAC 实时交集裁切 |
| `auth.accessGuard` | 至少持有任一 `ops:*:read` 权限 | `ops:schedule:read` / `ops:notification:read` / `ops:storage:read` 满足其一即放行模块准入，否则 `/mcp/ops` 返回 403、`/mcp` 自动跳过 |

---

## 三、MCP 原语契约清单

### 1. Tools 清单（共 8 个高语义工具）

| Tool 名称（独立端点） | 聚合网关名称 (`/mcp`) | 所需 Scope | 注解 | 核心入参（Zod Schema） | 行为与返回摘要 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `get_health_overview` | `ops_get_health_overview` | 任意 `ops:*:read`（模块 `accessGuard` 已校验，按持有 Scope 动态组装子段） | `readOnlyHint: true` | `{ alert_hours?: number (1~168, 默认 24) }` | 一站式健康总览：按当前 Token 权限动态返回 `schedule`（总数/运行中/已取消/存在失败记录的任务摘要）、`alerts`（近 N 小时 `warn`/`error` 按 `event` 分组统计 + 最新 5 条告警）、`storage`（最新快照时间、总对象数、总可读容量、Top 5 桶） |
| `list_jobs` | `ops_list_jobs` | `ops:schedule:read` | `readOnlyHint: true` | `{ group?: string, status?: string, keyword?: string, only_failed?: boolean, include_cancelled?: boolean (默认 true) }` | 查询定时任务快照列表，附带可读耗时 `lastDurationReadable`、`nextRunTime`、`failRuns` 与 `meta.title`/`group` |
| `trigger_job` | `ops_trigger_job` | `ops:schedule:write` | `idempotentHint: false` | `{ job_name: string }` | 按 `scheduleKey` 或 `jobName` 校验存在性后立即触发执行（`emitJob`），返回触发确认与任务展示名；不存在时列出可用 `scheduleKey` |
| `control_job` | `ops_control_job` | `ops:schedule:write` | `destructiveHint: true` | `{ job_name: string, action: 'cancel' \| 'resume' \| 'abort', abort_running?: boolean, reason?: string }` | 统一管控单个任务：`cancel`（暂停定时计划）、`resume`（恢复计划）、`abort`（仅中断当前单次执行） |
| `list_notifications` | `ops_list_notifications` | `ops:notification:read` | `readOnlyHint: true` | `{ event?: enum(NOTIFICATION_EVENT), levels?: ('info'\|'success'\|'warn'\|'error')[], only_alerts?: boolean, trace_id?: string, keyword?: string, since_hours?: number (默认 24), limit?: number (1~100, 默认 20) }` | 调用 `queryNotifications` 倒序查询通知/告警历史；`only_alerts: true` 等价于 `levels: ['warn', 'error']`；返回含 `traceId`、`level` 与解析后 `extra` |
| `list_notification_events` | `ops_list_notification_events` | `ops:notification:read` | `readOnlyHint: true` | `{}` | 返回 `NOTIFICATION_EVENT_META` 全部事件枚举、中文描述与典型 `action` 列表，辅助 Agent 精准筛选 |
| `get_storage_summary` | `ops_get_storage_summary` | `ops:storage:read` | `readOnlyHint: true` | `{}` | 返回最新一条存储快照（含 `totalCount`、`totalSizeBytes`、`totalSizeReadable`、按 MinIO 客户端聚类结果、各桶按容量倒序排列的 `bytes` + `readableSize`） |
| `trigger_storage_summary` | `ops_trigger_storage_summary` | `ops:storage:write` | `idempotentHint: true` | `{}` | 触发全库存储容量维度统计（`storageSummaryDimensions`），内置防重入锁（若已在统计中则直接返回 `in_progress` 提示，不并发重复扫描） |

### 2. Resources 清单（3 个只读快照资源）

| Resource 名称 | URI | 所需 Scope | 说明 |
| :--- | :--- | :--- | :--- |
| `schedule_snapshots` | `ops://schedule/snapshots` | `ops:schedule:read` | 当前全量定时任务状态快照 JSON |
| `storage_latest` | `ops://storage/latest` | `ops:storage:read` | 最新存储容量统计快照（含人类可读容量） |
| `notification_events` | `ops://notification/events` | `ops:notification:read` | 系统支持的通知领域事件元数据清单 |

### 3. Prompts 清单（1 个运维巡检提示词模板）

| Prompt 名称（独立 / 网关） | 所需 Scope | 入参 | 说明 |
| :--- | :--- | :--- | :--- |
| `daily_inspection` / `ops_daily_inspection` | `ops:schedule:read`, `ops:notification:read` | `{ hours?: string (默认 "24") }` | 引导 Agent 调用 `get_health_overview` / `list_notifications(only_alerts: true)` 排查定时任务失败、告警根因与存储容量，输出结构化运维巡检报告 |

---

## 四、服务层复用与目录规划

### 1. 存储统计 MinIO 聚类逻辑下沉（消除重复）
目前 [`src/api/routes/summary/storageSummaryApi.js`](../src/api/routes/summary/storageSummaryApi.js#L40-L61) 中内联了“按 MinIO 客户端 matcher 对 `bucketUsage` 聚类”的逻辑。将其提取到 [`src/modules/statistics/service/storageSummaryService.js`](../src/modules/statistics/service/storageSummaryService.js) 中导出 `getLatestStorageSummaryWithClients()`：
- `storageSummaryApi.js` 直接调用该方法，接口返回体保持 100% 不变；
- `opsMcpService.js` 同样复用该方法，并在其上追加 `formatFileSize` 可读容量字段与按容量降序排列的 `buckets` 摘要。

### 2. 新增 Ops MCP 编排服务 (`src/modules/ops/service/opsMcpService.js`)
将纯业务编排逻辑与 `src/api/mcp/opsMcp.js` 的 MCP 声明解耦（与 `todoMcpService.js` + `todoMcp.js` 保持一致架构）：
- `listScheduleJobsForMcp(filters)`：支持按 `group`、`status`、`keyword`、`onlyFailed`、`includeCancelled` 过滤并格式化 `lastDurationReadable`；
- `triggerScheduleJobForMcp(jobName)`：校验任务存在于当前快照后再执行 `emitJob`；
- `controlScheduleJobForMcp({ jobName, action, abortRunning, reason })`：校验存在性后分发 `cancelJob` / `resumeJob` / `abortJob`；
- `listNotificationsForMcp(filters)`：透传 `queryNotifications`，处理 `onlyAlerts` 快捷参数；
- `getStorageSummaryForMcp()`：复用 `getLatestStorageSummaryWithClients()` 并格式化 `totalSizeReadable` 与排序后的桶明细；
- `triggerStorageSummaryForMcp()`：带进程内防重入锁执行 `storageSummaryDimensions()`；
- `getHealthOverviewForMcp(scopeSet, { alertHours })`：根据当前 Token 持有的 `ops:*:read` 权限并行组装各子段。

### 3. 文件变更全景

```text
node-server/
├── src/
│   ├── api/
│   │   ├── mcp/
│   │   │   └── opsMcp.js                                   # [新增] defineMcpModule 声明 (/mcp/ops + /mcp 聚合)
│   │   └── routes/summary/
│   │       └── storageSummaryApi.js                        # [修改] 复用 storageSummaryService.getLatestStorageSummaryWithClients
│   └── modules/
│       ├── statistics/service/
│       │   └── storageSummaryService.js                    # [修改] 下沉 getLatestStorageSummaryWithClients
│       └── ops/service/
│           └── opsMcpService.js                            # [新增] 运维 MCP 高语义编排与防重入封装
└── test/
    └── opsMcp.test.js                                      # [新增] 隔离临时库单测（内网 CIDR 隔离、RBAC/Scope 裁切、Tools/Resources/Prompts 全链路）
```

> **零数据库 DDL 变更 & 零 PAT 常量变更**：所需 5 个权限点（`ops:schedule:read`、`ops:schedule:write`、`ops:notification:read`、`ops:storage:read`、`ops:storage:write`）已在 [`permissionConst.js`](../src/modules/account/constants/permissionConst.js) 和 [`apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js) 中预置就绪。

---

## 五、Agent 客户端接入与使用效果

### 1. 无需新增客户端配置（复用聚合网关 `/mcp`）
若客户端已指向 `/mcp`：
- 只需由管理员通过 `client-manage` 签发一枚同时勾选 `todo:*` + `ops:*`（或按需只勾选 `ops:*:read`）的 PAT；
- **在内网开发机/Coder 环境**：连接 `/mcp` 自动同时发现 `todo_*` 与 `ops_*` 工具；
- **在公网环境**：即使使用同一枚 PAT 连接 `/mcp`，因 `ops` 声明了 `allowLanCIDR`，`ops_*` 自动隐身、仅暴露 `todo_*`；
- **若需独立接入**：也可单独配置 `https://<domain>/mcp/ops`。

---

## 六、分阶段实施计划与验证 Checklist

### Phase 1: 存储汇总逻辑下沉与 Ops 编排服务
- [x] **1.1** 在 `src/modules/statistics/service/storageSummaryService.js` 提取并导出 `getLatestStorageSummaryWithClients()`，让 `storageSummaryApi.js` 复用（保证原 HTTP 响应 100% 不变）。
- [x] **1.2** 新建 `src/modules/ops/service/opsMcpService.js`，实现 8 个运维工具的业务编排、参数校验、可读格式化（`formatFileSize`/`formatDuration`）及存储统计防重入保护。

### Phase 2: 声明 `opsMcp.js` 模块并自动接入 MCP 平台
- [x] **2.1** 新建 `src/api/mcp/opsMcp.js`（`allowCIDR: allowLanCIDR`、`hideUnauthorized: true`、OR 语义 `accessGuard`、8 Tools + 3 Resources + 1 Prompt）。

### Phase 3: 语法校验与隔离自动化测试
- [x] **3.1** 对所有新增与修改文件执行 `node --check` 语法校验。
- [x] **3.2** 编写并运行隔离临时库单测 `test/opsMcp.test.js`：
  - [x] 验证 `loadMcpModules('@/src/api/mcp')` 自动加载 `todo` 与 `ops` 且聚合网关无命名冲突；
  - [x] 验证仅含 `todo:read` 的 PAT 访问 `/mcp/ops` 返回 403，且在 `/mcp` 中不暴露任何 `ops_*` 工具；
  - [x] 验证仅含 `ops:notification:read` 的 PAT 访问 `/mcp/ops` 返回 200，仅可见通知只读工具（写工具与调度/存储工具均隐藏）；
  - [x] 验证全量 `ops` 权限 PAT 在公网 IP (`113.80.25.207`) 下连接 `/mcp` 自动隐藏全部 `ops_*` 工具，在内网 IP (`192.168.31.50`) 下完整可见并可正常调用 `get_health_overview`、`list_jobs`、`list_notifications`、`get_storage_summary`、Resources 与 `daily_inspection` Prompt；
  - [x] 验证管理员降权为 `user` 后，既有 `ops` PAT 立即失去 `/mcp/ops` 访问权（403）并在 `/mcp` 中隐藏 `ops_*`；
  - [x] 验证 `trigger_job` / `control_job` 对不存在任务名的友好业务报错与防误操作校验。
- [x] **3.3** 全量回归既有单测 `test/mcpFramework.test.js`、`test/magicBookTodoMcp.test.js`、`test/accountRbacAuth.test.js`、`test/notificationObservability.test.js`、`test/magicBookDeviceSession.test.js`、`test/magicBookTodoVscode.test.js`。
- [x] **3.4** 使用 `client-manage` / `client-account` 签发含 `ops:*` Scope 的 PAT，重启部署 `node-server` 后通过 MCP 客户端实测 `/mcp` 与 `/mcp/ops`（已验证通过）。
