# `node-server` 通知通道 SSE 化与多用户受众路由重构方案

> 本文档规划将 `node-server` 中现有的多个单向 WebSocket 推送频道（`/channel/notification`、`/channel/rssSubscription`）重构为 **「统一复用 `SSEClient` / `SSEStore` + `src/api/sse/notification.js` + `POST /events/notification`（`fetch` + Bearer / RBAC 鉴权）+ 单连接逻辑 `channel` + `scope_type / scope_value` 受众路由」**，彻底消除 WebSocket 无用户鉴权、URL 泄露凭据、多频道多连接与离线无法按人补拉等架构问题。  
> 关联客户端待办：[`magic-book/todo/Todo-NotificationSseRefactor.md`](../../magic-book/todo/Todo-NotificationSseRefactor.md)  
> 关联 RBAC 与运维文档：[`Todo-AccountRoleAuth.md`](./Todo-AccountRoleAuth.md)、[`Todo-RbacHardening.md`](./Todo-RbacHardening.md)、[`Todo-NotificationObservability.md`](./Todo-NotificationObservability.md)

---

## 一、现状问题与目标架构

### 1. 现状痛点
- **纯单向推送却背负全双工复杂度**：[`src/api/sockets/notification.js`](../src/api/sockets/notification.js) 与 [`src/api/sockets/rssSubscription.js`](../src/api/sockets/rssSubscription.js) 的 `onMessage` 均为空实现，完全没有客户端上行业务交互。
- **鉴权割裂与多用户越权隐患**：
  - `/channel/notification` 仅靠共享 TOTP 密钥建连，不校验用户身份与权限，连未登录游客也能收到全部运维告警、K3S 热更新及个人签到报告；
  - `/channel/rssSubscription` 在 URL Query 中明文传递 `uname` 与 `password` 哈希，且无离线补拉机制。
- **物理连接与逻辑频道强耦合**：[`wsStorage.js`](../src/modules/socket/wsStorage.js) 为每个 `channel` 独立起一个 `WebSocketServer`，无法单连接多路复用。

### 2. 目标架构（全面复用现有 SSE 体系，零重复轮子）
- **统一底层基础设施**：直接增强并复用现有 [`SSEClient`](../src/core/infra/sseClient.js) + [`SSEStore`](../src/modules/socket/sseStorage.js) + `src/api/sse/*` 自动加载机制 + [`sseEventApi.js`](../src/api/routes/sseEventApi.js) 入口。
- **统一公网认证入口**：在 [`sseEventApi.js`](../src/api/routes/sseEventApi.js) 中新增 `POST /events/notification`（保留原有内网 `GET /events` 服务 `executor` 等现有频道，零破坏），直走标准 `authorizationFilter`（Bearer Token + `client-id` + `client-secret` + `device-id` + 实时 RBAC），天然兼容 Electron 主进程与浏览器 `fetch` 流式读取。
- **物理连接与逻辑 `channel` 解耦**：客户端只维护 **1 条 SSE 连接 + 1 个 `lastId` 游标**，数据库 `channel_notification.channel` 字段退化为逻辑业务域（`notification` / `rssSubscription` / 未来 `todo` / `account`）。
- **三类受众路由模型（`scope_type` + `scope_value`）**：
  - `'permission'`：按实时权限点过滤投递（全部存量运维与系统通知默认 `scope_type = 'permission'`、`scope_value = 'ops:notification:read'`）；
  - `'user'`：按 `uid` 定向精准投递（如个人追番更新、待办提醒、新设备登录安全提醒）；
  - `'broadcast'`：全员广播（面向全部已登录用户）。

---

## 二、具体实施方案

### 1. 数据库 Schema 迁移（`socket.db -> channel_notification`）

1. **DDL 更新（[`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml)）**：
   - 为 `channel_notification` 新增字段：
     ```sql
     `scope_type` varchar(24) NOT NULL DEFAULT 'permission',
     `scope_value` varchar(64) NOT NULL DEFAULT 'ops:notification:read'
     ```
   - 新增复合索引：
     ```sql
     CREATE INDEX `idx_channel_notification_scope_id` ON channel_notification(`scope_type`, `scope_value`, `id`);
     ```
2. **存量库幂等迁移（[`src/modules/migrations/`](../src/modules/migrations/)）**：
   - 通过现有迁移框架检查 `channel_notification` 表结构，缺失列时执行 `ALTER TABLE` 添加 `scope_type`（默认 `'permission'`）与 `scope_value`（默认 `'ops:notification:read'`）并补建索引；
   - **存量零破坏**：所有历史运维通知自动归属 `ops:notification:read` 受众，普通用户不可见。

---

### 2. 常量、仓储与发布服务改造

1. **常量定义（[`src/modules/notification/constants/notificationConst.js`](../src/modules/notification/constants/notificationConst.js)）**：
   - 新增受众类型枚举：
     ```js
     export const NOTIFICATION_SCOPE_TYPE = Object.freeze({
         PERMISSION: 'permission',
         USER: 'user',
         BROADCAST: 'broadcast'
     });
     ```
   - 保留并复用 `NOTIFICATION_CHANNEL`、`NOTIFICATION_EVENT`、`NOTIFICATION_LEVEL`。

2. **仓储层升级（[`src/modules/notification/repository/notificationRep.js`](../src/modules/notification/repository/notificationRep.js)）**：
   - `insertNotification` 新增 `scopeType`（默认 `'permission'`）与 `scopeValue`（默认 `'ops:notification:read'`）写入；
   - 新增 **`selectAccessibleNotifications({ uid, permissions, hasWildcard, channels, lastId, limit })`**：
     - **必须在 SQL `WHERE` 层完成受众过滤后再 `LIMIT`**（避免普通用户被运维告警占满 `LIMIT` 导致漏拉个人通知）：
       ```sql
       WHERE id > ?
         AND (
           scope_type = 'broadcast'
           OR (scope_type = 'user' AND scope_value = ?)
           OR (scope_type = 'permission' AND (/* hasWildcard ? 1=1 : scope_value IN (...) */))
         )
         /* 若传入 channels 白名单，则附加 AND channel IN (?, ...) */
       ORDER BY id DESC LIMIT ?
       ```
       再按 `id ASC` 顺序回放给客户端。
   - 现有运维检索 `selectRecentNotifications`（供 `ops_list_notifications` MCP 使用）保持向后兼容并透出 `scopeType` / `scopeValue`。

3. **发布与写扩散改造（[`src/modules/notification/service/notificationService.js`](../src/modules/notification/service/notificationService.js)）**：
   - 将 `pushNotification(payload, createBy)` 统一归口至 `notificationService.js`（旧 `src/api/sockets/notification.js` 保留短暂 re-export 兼容所有调用点）：
     - 落库后直接调用 `broadcastSSE('notification', event, broadcastData, { eventId: lastId, logicalChannel, scopeType, scopeValue, targetUid })`；
     - 支持在载荷中显式指定 `channel`、`scopeType`、`scopeValue`（不传时默认 `channel = 'notification'`、`scopeType = 'permission'`、`scopeValue = 'ops:notification:read'`，现有运维调用点零改动即可安全收口）；
     - 新增语义化快捷封装：`pushUserNotification(uid, payload, createBy)` 与 `pushBroadcastNotification(payload, createBy)`。
   - 改造 `pushRssSubscription`：
     - 由「存全站大 JSON + 推送时反查在线用户收藏」改为**写扩散（Fan-out on Write）**：查出收藏了更新番剧的受众 `uid` 列表，为每个命中用户写入 `channel = 'rssSubscription'`、`scopeType = 'user'`、`scopeValue = String(uid)` 的个人通知并调用 `broadcastSSE` 定向推送，天然支持离线按 `lastId` 补拉。

---

### 3. 增强现有 `SSEClient` 与 `SSEStore`（零破坏兼容现有频道）

1. **增强 [`src/core/infra/sseClient.js`](../src/core/infra/sseClient.js)**：
   - 保留 30s 心跳、`X-Accel-Buffering: no`、配置热刷新与 `barrage` / `executor` 全部兼容行为；
   - 自动记录可信用户上下文 `#userInfo`（取自 `req.userInfo`：`{ uid, uname, clientId, deviceId }`）以及可扩展元信息 `#meta`（如订阅的逻辑 `channels` 集合），暴露 `getUid()`、`getUserInfo()`、`getClientId()`、`getDeviceId()`、`getRequest()`、`setMeta()` / `getMeta()`；
   - `#uname` 优先取 `req.userInfo?.uname`，无登录态时回落 `req.query?.uname ?? 'default'`；
   - 升级 `emitEvent(event, message, opts)`：
     - 支持 `canWrite` 返回 `boolean | Promise<boolean>`（异步安全校验）；
     - 当 `opts?.eventId !== undefined && opts?.eventId !== null` 时，输出标准 SSE 帧头 `id: ${opts.eventId}\n`；
     - 同步支持 `emitEventAsync`（或使 `emitEvent` 兼容异步 `canWrite` 判定，避免重复写帧逻辑）。

2. **增强 [`src/modules/socket/sseStorage.js`](../src/modules/socket/sseStorage.js)**：
   - `store(req, res, { channel } = {})`：
     - 允许路由显式传入 `channel`（缺省仍读取 `req.query?.channel`）；
     - 支持 `validator` 返回 `boolean | Promise<boolean>`；
     - 当 `client.getUid() > 0` 时，自动维护二级索引 `#clientsByUid: Map<string, Map<number, Set<SSEClient>>>`（`channel -> uid -> Set<SSEClient>`），连接关闭时同步清理。
   - `broadcast(channel, event, message, opts)`：
     - 当 `opts?.targetUid` 存在时，直接从 `#clientsByUid` **$O(1)$ 命中目标用户连接**；否则遍历该频道活跃连接；
     - 兼容异步 `canWrite` 过滤，异常隔离不中断其他客户端投递。
   - 新增 **`closeSSEClients(channel, predicate)`**（导出 `closeSSEClients`）：
     - 供 `userLogout`、`revokeUnifiedSession*`、`resetPassword`、`resetUserPasswordByAdmin` 与降权失权回收时，按 `(uid, clientId, deviceId)` 主动关闭目标用户的在线 `SSEClient`。

---

### 4. 在 `src/api/sse/notification.js` 注册通知频道 & 归口 `sseEventApi.js`

1. **新增 [`src/api/sse/notification.js`](../src/api/sse/notification.js)**（与 `executor.js` 并列，由 `sseInitialize()` 自动扫描注册）：
   ```js
   export default defineSSEChannel({
       channel: NOTIFICATION_CHANNEL.NOTIFICATION,
       allowPublicEntry: false, // 仅允许经认证入口 POST /events/notification 接入，拒绝 GET /events 无鉴权接入
       validator: (req) => Boolean(req.userInfo?.id > 0),
       onConnected: async (client) => {
           // 1. 解析 lastId（兼容 Last-Event-ID 头 / req.body.lastId / req.query.lastId）与可选 logical channels 过滤并存入 client.setMeta
           // 2. 调用 resolveUserAccess(client.getUid()) 获取实时权限
           // 3. 调用 selectAccessibleNotifications(...) 按 SQL 层受众过滤补拉历史并逐条 client.emitEvent(ntf.event, ntf, { eventId: ntf.id })
       },
       canWrite: async (_query, opts, client) => {
           // 1. 若 client 指定了逻辑 channels 订阅集合且不包含 opts.logicalChannel -> false
           // 2. scopeType === 'broadcast' -> true
           // 3. scopeType === 'user' -> Number(opts.scopeValue) === client.getUid()
           // 4. scopeType === 'permission' -> const access = await resolveUserAccess(client.getUid()); return hasAllPermissions(access.permissions, opts.scopeValue);
       }
   });
   ```

2. **统一路由入口（[`src/api/routes/sseEventApi.js`](../src/api/routes/sseEventApi.js)）**：
   - **保留现有 `GET /events`**（内网 `allowCIDR` + `query.secret`）：仅允许未声明 `allowPublicEntry: false`（即原有内网频道如 `executor`）接入，**绝不允许从 `GET /events` 绕过鉴权连入 `notification` 频道**；
   - **新增认证流式入口 `POST /events/notification`**：
     - `method: POST`
     - `needSecret: () => 'mAou5820.notification'`
     - `needAuth: true`（由 `authorizationFilter` 完成 Bearer Token、`client-id`、`client-secret`、`device-id` 及实时 RBAC 校验）
     - `maybeStream: true`、`ignoreReturn: true`、`ignoreTrace: true`
     - 请求体：`{ lastId?: number, channels?: string[], limit?: number }`（兼容请求头 `Last-Event-ID`，`limit` 封顶 50，默认 20）
     - 回调：`storeSSE(req, res, { channel: NOTIFICATION_CHANNEL.NOTIFICATION })`。

---

### 5. 旧 WebSocket 频道平滑下线与未来 Web 端接入约定

1. **分步切换顺序**：
   - **Step 1**：`node-server` 上线 `POST /events/notification`、`src/api/sse/notification.js`、数据库迁移与 `SSEClient`/`SSEStore` 增强，同时将 `/channel/rssSubscription` 设为 `disabled: true`；
   - **Step 2**：完成 `magic-book` 客户端切换至 `POST /events/notification`（见 `magic-book/todo/Todo-NotificationSseRefactor.md`）并完成实机联调；
   - **Step 3**：移除旧 `/channel/notification` 与 `/channel/rssSubscription` WebSocket 频道（如 `wsStorage` 已无其他 WS 频道则一并评估清理 `ws` / TOTP 死代码）。
2. **未来 Web 端接入规范（`node-manage` / `node-anime` / `node-todo`）**：
   - 统一使用 `fetch` + `ReadableStream` 消费 `POST /events/notification`（不依赖原生 `EventSource`）；
   - Web 多标签页使用 `BroadcastChannel` + `Web Locks` 选主共享 1 条 SSE 连接，页面切后台超阈值主动休眠断连，切回前台按 `lastId` 重连补拉；
   - 公开大众低频场景（如 `node-anime` 追番提醒）优先采用切回前台增量拉取或 PWA Web Push，按需再开启登录态 SSE。

---

## 三、验收与校验 Checklist

- [x] **1.1** 更新 `resource/application-sqlite.yaml` 与 `src/modules/migrations/`：为 `channel_notification` 幂等新增 `scope_type`、`scope_value` 列及复合索引 `idx_channel_notification_scope_id`（另附迁移 SQL `resource/execution/20261208_150000/socket_notification_scope.sort_1.sql`）。
- [x] **1.2** 增强 `src/core/infra/sseClient.js` 与 `src/modules/socket/sseStorage.js`：支持 `req.userInfo` 身份绑定、标准 `id:` 帧、异步 `validator`/`canWrite`、`#clientsByUid` 索引、`store(req, res, { channel })` 与 `closeSSEClients(channel, predicate)`，保持现有 `executor` 频道 100% 兼容，并清理无用 `src/api/sse/barrage.js`。
- [x] **1.3** 更新 `notificationConst.js`、`notificationRep.js`、`notificationService.js`：实现三类受众模型、SQL 层受众过滤补拉 `selectAccessibleNotifications`、统一 `pushNotification` / `pushUserNotification` 与 `pushRssSubscription` 写扩散。
- [x] **1.4** 新增 `src/api/sse/notification.js` 并在 `src/api/routes/sseEventApi.js` 注册 `POST /events/notification`（同时防止 `GET /events` 绕过鉴权连入 `notification`），接入登出/踢设备/改密主动断连钩子。
- [x] **1.5** 新增单元测试（`test/notificationSse.test.js`）：
  - 断言存量运维通知默认落入 `permission / ops:notification:read`，普通用户无法实时接收也无法经 `lastId` 补拉；
  - 断言普通用户在存在大量运维告警时，仍能通过 SQL 层受众过滤准确补拉到自己的 `scope_type = 'user'` 个人通知（验证无 `LIMIT` 饥饿）；
  - 断言 `pushUserNotification` 经 `SSEStore` 的 `uid` 索引仅投递给目标用户在线连接（支持同账号多设备），且输出标准 `id:` / `event:` / `data:` 帧；
  - 断言管理员降权后实时停止推送运维通知，且登出/踢设备/改密时通过 `closeSSEClients` 主动关闭对应 SSE 连接；
  - 断言 `GET /events?channel=notification` 被拒绝，无法绕过用户鉴权。
- [x] **1.6** 禁用并最终清理旧 `/channel/rssSubscription` 与 `/channel/notification` WebSocket 频道（已物理移除 `src/api/sockets/{notification,rssSubscription}.js`、`src/api/routes/socket/notificationApi.js` 及 `notificationService.js` 旧 WS 转发逻辑，新增 `#notification` 统一门面并保留底层 WebSocket 通用基座）。
- [x] **1.7** 运行全量相关测试套件确认 100% 通过，并与 `magic-book` 完成端到端实机联调。
