# 实时通道（SSE & WebSocket）统一准入与鉴权底座重构设计 (`node-server`)

> 本文档规划将 `node-server` 的两条实时长连接协议通道——**SSE（`SSEStore` / `src/api/sse/`）**与 **WebSocket（`WSStore` / `src/api/sockets/` / `wsUpgradePlugin`）**——纳入与 HTTP 路由（`#http` + `AuthEngine`）完全同构的声明式安全治理体系：
> 1. **薄接入基座 + 频道声明式自治**：`sseEventApi.js` 退化为纯协议接入基座，各 SSE / WebSocket 频道通过 `defineSSEChannel` / `defineSocketChannel` 声明与 HTTP 路由一致的 `needAuth` / `allowCIDR` / `needSecret`（或 TOTP）策略，`validator` 回归纯业务校验；
> 2. **共享实时通道准入管线 + 握手前置拦截**：抽离通用通道准入执行器复用 `AuthEngine`；WebSocket 全部准入与鉴权前移至 HTTP `upgrade` 阶段、`handleUpgrade()` 之前执行，拒绝直接返回标准 `401 / 403 / 404 / 503` HTTP 响应，绝不先升 `101` 再 `close(1000)`；
> 3. **浏览器原生流连接认证闭环 + 全协议审计守门**：规划一次性短效握手票据（Stream Ticket）支撑浏览器原生 `EventSource` / `WebSocket` 接入 RBAC；`WSStore` 补齐 `uid` 二级索引、主动踢线与停机优雅下线（`1001`）；`routeAuthAudit.test.js` 将 HTTP + SSE + WS 三类入口纳入全量审计。
>
> 关联文档：[`Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md)、[`Todo-HttpKernelExtraction.md`](./Todo-HttpKernelExtraction.md)、[`Todo-NotificationSseRefactor.md`](./Todo-NotificationSseRefactor.md)、[`Todo-AccountLifecycleAndProfile.md`](./Todo-AccountLifecycleAndProfile.md)

---

## 一、背景与现状诊断

对比现行 HTTP 路由治理（`#http` + `rbacAuthPlugin` + `AuthEngine` + `routeAuthAudit`），实时长连接侧存在 5 处结构性短板：

| 痛点类别 | 现状事实 | 核心风险 |
| :--- | :--- | :--- |
| **1. SSE 通用入口与单频道身份耦合** | [`sseEventApi.js`](../src/api/routes/sseEventApi.js) 的 `GET /events` 是按 `?channel=` 分发的通用入口，却硬编码了 `needAuth: authService('sse-executor')` 与 `allowCIDR`；且 `query.secret` 校验写在 Stage 3 `preCheck` | Stage 1 先放行注入 `service` actor，Stage 3 才校验密钥；新增其他频道时无法按频道差异化鉴权；实际调用方 [`node-manage/SSHExecutor.vue`](../../node-manage/src/components/SSHExecutor.vue) 是后台管理员浏览器而非内网服务 |
| **2. SSE 校验黑盒与错误码坍缩** | [`sseStorage.js`](../src/modules/socket/sseStorage.js) 仅调用自由函数 `validator(req, clients)`，返回 `false` 一律写死 `403 Channel invalid.` | 无法区分 `404`（无频道）/ `401`（未登录）/ `403`（无权限）/ `400`（参数错误）；[`executor.js`](../src/api/sse/executor.js) 的 `validator` 仅校验 `uname` 非空不重名，一旦路由基座改为 `public` 会成为审计盲区 |
| **3. WebSocket 鉴权时机倒置（先 101 后断开）** | [`wsUpgradePlugin.js`](../src/api/core/plugins/wsUpgradePlugin.js) 在 `httpServer.on('upgrade')` 中不做校验直接 `handleUpgrade()` 升 `101`，随后才在 [`wsStorage.js`](../src/modules/socket/wsStorage.js) 的 `wss.on('connection')` 内校验并调用 `ws.close(1000)` | 非法连接浪费协议升级资源；`1000` 是正常关闭码，客户端无法识别鉴权拒绝；未捕获畸形 `Host` 头 `new URL(...)` 异常 |
| **4. `wsStorage` 游离于 RBAC 与账号生命周期外** | `wsStorage.js` 仅支持 `ipBlocker` + TOTP + 同步 `validation`；[`SocketClient`](../src/core/infra/socketClient.js) 无 `actor` / `uid`；连接池仅为扁平数组 `clients: []` | 无法接入 `AuthEngine`；账号禁用、改密、降权、踢设备时仅切断了 SSE 连接，无法同步踢出 WebSocket 在线连接；停机排水未发 `1001 Going Away` |
| **5. 浏览器原生 `EventSource` / `WebSocket` 缺标准认证通道** | 浏览器原生 API 无法携带自定义 `Authorization` / `client-id` Header | 被迫把硬编码 `secret` 塞入 URL Query（暴露在浏览器历史与代理日志中）或为每个频道单独建 `POST` 路由 |

> **改造窗口优势**：当前 `src/api/sockets/` 目录为空（仅 `.gitkeep`），`src/api/sse/` 仅包含 `executor.js` 与 `notification.js` 两个频道，此时重构架构几乎无历史包袱。

---

## 二、总体目标架构：三协议同构准入治理

```mermaid
flowchart TD
    subgraph Entry["协议接入薄基座"]
        SSE_GET["GET /events?channel=... (authPublic)"]
        SSE_POST["POST /events/notification (保留向后兼容)"]
        WS_UPG["httpServer.on('upgrade') -> /channel/:channel"]
    end

    subgraph Admission["共享实时通道准入管线 (channelAdmission.js)"]
        A1["1. 频道查找 (不存在 -> 404)"]
        A2["2. 停机排水检查 (draining -> 503)"]
        A3["3. Edge 防护: ipBlocker (403) -> allowCIDR (403)"]
        A4["4. 凭据解析: Header / Query Secret / TOTP / Stream Ticket (401)"]
        A5["5. AuthEngine.authenticateAndAuthorize (401/403 -> 注入 req.actor & req.userInfo)"]
        A6["6. 频道业务 validator(req, clients) (400/403)"]
        A1 --> A2 --> A3 --> A4 --> A5 --> A6
    end

    SSE_GET --> A1
    SSE_POST --> A1
    WS_UPG --> A1

    A6 -- "SSE" --> SSEStore["SSEStore: 建立 text/event-stream\n#clientsByUid 索引 / 广播 / 踢线"]
    A6 -- "WebSocket" --> WSStore["WSStore: wss.handleUpgrade() 升 101\n#clientsByUid 索引 / 广播 / 踢线 / 1001 停机"]
```

---

## 三、核心设计方案

### 3.1 统一声明式通道配置契约（[`types/socketTypes.d.ts`](../types/socketTypes.d.ts)）

抽离公共基础类型 `RealtimeChannelSecurityConfig`，让 `SSEChannelConfig` 与 `SocketChannelConfig` 与 HTTP `ApiRouteConfig` 保持完全一致的声明体验：

```ts
export interface RealtimeChannelSecurityConfig {
  /** 频道唯一标识名 */
  channel: string;
  /** 是否禁用当前频道（默认 false） */
  disabled?: boolean;
  /** 来源 CIDR / 主机白名单（复用 hostMatchUtil） */
  allowCIDR?: ReadonlyArray<string>;
  /** 可选静态或动态通信密钥（支持 Header `secret` 或按策略允许 Query `secret`） */
  needSecret?: string | (() => string);
  /** 允许从 URL Query `?secret=` 读取密钥（仅限浏览器原生 EventSource/WebSocket 过渡场景，默认 false） */
  allowQuerySecret?: boolean;
  /** 是否启用 TOTP 动态口令校验（兼容旧 WS 能力，默认 false） */
  totpSecret?: boolean;
  /** 是否允许通过一次性短效 Stream Ticket 完成握手认证（默认 false） */
  allowStreamTicket?: boolean;
  /**
   * 声明式鉴权策略（必填，Default Deny）
   * 直接复用 authPublic / authOptional / authService / authAuthenticated / authManage / authPermission / authAnyOf
   */
  needAuth: boolean | ApiNeedAuthConfig;
}
```

- **`SSEChannelConfig`** 继承 `RealtimeChannelSecurityConfig`：
  - 保留 `allowPublicEntry`（默认 `true`）、`rawData`、`onConnected`、`onConfigurationRefreshed`、`canWrite`、`onDisconnected`；
  - `validator?: (req, clients) => boolean | Promise<boolean>` 变为**可选纯业务校验**（例如 `executor.js` 的 `uname` 去重、`label` 必填校验），鉴权完全交给 `needAuth` 与 `AuthEngine`。
- **`SocketChannelConfig`** 继承 `RealtimeChannelSecurityConfig`：
  - 新增可选 `path`（默认 `/channel/${channel}`）；
  - 统一命名为 `validator?: (req, clients) => boolean | Promise<boolean>`（兼容旧 `validation` 命名或直接清理，因当前无存量频道建议直接统一为 `validator`）；
  - 保留 `onConnect`、`onMessage`、`onDisconnected`、`printMessage`（修复 `printMessage` 实际生效）。

---

### 3.2 共享实时通道准入执行器（`src/modules/socket/channelAdmission.js`）

抽离零耦合的通道准入模块，供 `SSEStore` 与 `WSStore` 共用：

1. **启动期编译：`compileChannelPolicy(protocol, channelConf, authEngine)`**
   - 当频道声明 `totpSecret: true` 且未配置自定义 `serviceCheck` 时，将其封装为标准 `serviceCheck` 透传给 `authEngine.compileRouteAuth()`（保持 `AuthEngine` 零 TOTP 耦合，同时完整通过 `strict` 模式无防护 `service` 校验）；
   - 调用 `authEngine.compileRouteAuth(\`\${protocol}:\${channelConf.channel}\`, effectiveConf)`，自动执行 Default Deny、权限码合法性（禁 `*`）、`CLIENT_REQUIRED_PERMISSIONS` 特权客户端必带细粒度权限及 `service` 防护检查，启动期 Fail-Fast。
2. **连接期准入：`admitChannelRequest(req, channelConf, compiledPolicy, { clients, authEngine, checkIpBlocker, skipPreAuthenticated })`**
   - 规范化 `req.query`（对原生 `http.IncomingMessage` 升级请求按安全 `try/catch new URL(req.url, 'http://localhost')` 补齐 `req.query`，不信任恶意 `req.headers.host`）；
   - **专属路由防重复校验**：当经由专属 HTTP 路由（如 `POST /events/notification`，`publicEntry: false`）进入且上游 `rbacAuthPlugin` / 路由层已完成签名与用户认证（`req.actor?.isAuthenticated` 或测试态 `req.userInfo` 已就绪）时，跳过重复 `ipBlocker` / `needSecret` / `touchDeviceActiveTime`，仅执行频道级权限校验与业务 `validator`，避免二次查库与误伤既有单测；
   - **Step 1 边缘防护**（通用基座与 WS 握手执行）：`ipBlocker.check(realIp, protocol)`（失败抛 `403`）→ `allowCIDR` 校验（复用 `hostMatchUtil`，失败抛 `403`）；
   - **Step 2 通信密钥 / TOTP 校验**：
     - 若声明 `totpSecret: true`：校验 `totpCrypto.verify(req.query?.secret ?? '')`（失败抛 `401`）；
     - 若声明 `needSecret`：比对 Header `secret`（Base64，与 HTTP `needSecretGuard` 一致）；若 `allowQuerySecret: true` 则允许回落比对 `req.query?.secret`（失败抛 `401`）；
   - **Step 3 一次性 Stream Ticket 还原（Phase 5 预留扩展，见 3.5）**：若 `allowStreamTicket: true` 且携带 `?ticket=`，原子消费票据并注入可信 `req.userInfo` 供 `AuthEngine` 实时展开最新 RBAC 权限；
   - **Step 4 RBAC 鉴权**：执行 `authEngine.authenticateAndAuthorize(req, compiledPolicy, channelConf)`，保证 `req.actor` 不可变挂载（用户态同步填充 `req.userInfo`）；
   - **Step 5 业务 `validator`**：若声明 `validator`，执行 `await validator(req, clients)`，返回 `false` 抛 `400`（若内部主动调用 `__throwMessage` 则透传其状态码与安全消息）。

---

### 3.3 `SSEStore` 与 `sseEventApi.js` 重构方案

1. **薄接入基座（[`src/api/routes/sseEventApi.js`](../src/api/routes/sseEventApi.js)）**：
   - `GET /events` 定位为通用 SSE 协议接入基座：
     - `needAuth: authPublic()`（不再硬编码 `authService('sse-executor')`）；
     - `ignoreSecret: true`、`ignoreTrace: true`、`maybeStream: true`、`ignoreReturn: true`；
     - 移除写死的顶层 `allowCIDR` 与 `preCheck(query.secret)`，彻底下沉给各频道声明；
   - `POST /events/notification` 保留向后兼容（前端通过 `fetch` 携带 `Authorization` + `secret` 头接入，仍复用 `SSEStore` 同一套准入管线，或将路由层 `needAuth`/`needSecret` 与频道配置保持单一来源，避免重复校验）；
   - 清理旧注释中的 `authorizationFilter` 遗留字样。
2. **`SSEStore` 升级（[`src/modules/socket/sseStorage.js`](../src/modules/socket/sseStorage.js)）**：
   - `sseInitialize()` 与 `registerChannel()` 调用 `compileChannelPolicy('sse', channelConf, authEngine)` 预编译策略；
   - `store(req, res, options)` 改为调用 `admitChannelRequest(...)`：
     - 频道不存在 → 返回 `404`；
     - 准入抛出异常 → 按 `err?.status` 返回准确状态码（`400` / `401` / `403` / `503`）与安全脱敏消息（绝不泄露未知运行时 `Error.message`）；
     - 准入通过 → 实例化 `SSEClient`（优先从 `req.actor` 读取可信 `uid` / `uname` / `clientId` / `deviceId`）。
3. **现存两个 SSE 频道迁移**：
   - [`src/api/sse/executor.js`](../src/api/sse/executor.js)：
     - **Phase 1~4 兼容态**（不动 `node-manage` 前端）：声明 `allowCIDR`、`needSecret: () => 'mAou5820.sseEvents'`、`allowQuerySecret: true`、`needAuth: authService('sse-executor')`，`validator` 仅保留 `uname` 非空去重；
     - **Phase 5 目标终态**（后续跨仓联调升级）：切换为 `needAuth: authManage(PERMISSION.OPS_SYSTEM_READ)` + `allowStreamTicket: true`（或改走 `POST /events/executor`），彻底封堵局域网未登录订阅 SSH 输出隐患。
   - [`src/api/sse/notification.js`](../src/api/sse/notification.js)：声明 `allowPublicEntry: false`、`needAuth: authAuthenticated()`，保持 `POST /events/notification` 独立路由向后兼容（`needAuth: true` 保持与 [`test/notificationSse.test.js`](../test/notificationSse.test.js) 兼容），直接复用 `req.actor`。

---

### 3.4 `WSStore`、`SocketClient` 与 `wsUpgradePlugin` 重构方案

1. **单例化 `WSStore`（[`src/modules/socket/wsStorage.js`](../src/modules/socket/wsStorage.js)）**：
   - 从散装模块变量升级为类 `SSEStore` 的 `WSStore` 单例：
     - `registerChannel(channelConf)`：预编译 `compileChannelPolicy('ws', channelConf, authEngine)`，维护 `Map<pathname, WSChannelEntry>`（$O(1)$ 路径查表替代 `.some()` 线性扫描）；
     - 维护 `#clientsByChannel` 与 `#clientsByUid`（$O(1)$ 按 `uid` 定向投递与精准踢线）；
     - 导出标准管理接口：`wsInitialize()`、`registerWSChannel()`、`getWSConnections()`、`getWSClients(channel)`、`broadcastWS(channel, message, opts)`、`closeWSClients(channel, predicate)`、`closeAllWSClients(code, reason)`。
2. **握手前前置拦截（[`src/api/core/plugins/wsUpgradePlugin.js`](../src/api/core/plugins/wsUpgradePlugin.js)）**：
   - 监听 `httpServer.on('upgrade', async (req, socket, head) => { ... })`：
     - 安全解析 `pathname`（使用固定 base `'http://localhost'`，绝不拼接不可信 `req.headers.host`）；
     - 查无频道 → 直接写回 `HTTP/1.1 404 Not Found` 并 `socket.destroy()`；
     - 服务排水中 → 直接写回 `HTTP/1.1 503 Service Unavailable` 并 `socket.destroy()`；
     - 在 `wss.handleUpgrade()` **之前**执行 `admitChannelRequest(req, entry.config, entry.compiledAuth, ...)`；
     - 准入失败 → 写回标准 HTTP 拒绝响应（`400` / `401` / `403`）并 `socket.destroy()`，**绝不升级到 `101`**；
     - 准入通过 → 调用 `entry.wss.handleUpgrade(req, socket, head, (ws) => entry.wss.emit('connection', ws, req))`。
   - **停机排水联动（`HttpKernel.onDraining`）**：在 [`src/core/http/httpKernel.js`](../src/core/http/httpKernel.js) 新增零宿主依赖的通用钩子 `onDraining(hook)`（在 `stop()` 将 `#draining` 置为 `true` 后、等待 `graceMs` 前立即触发）；`wsUpgradePlugin` 注册该钩子，停机时第一时间向全部活跃 WS 连接发送 `1001 Going Away` 优雅下线，避免长连接白白拖满停机宽限期。
3. **`SocketClient` 增强（[`src/core/infra/socketClient.js`](../src/core/infra/socketClient.js)）**：
   - 挂载只读 `actor`（提供 `getActor()`、`getUid()`、`getUname()`、`getClientId()`、`getDeviceId()`）；
   - `close(code = 1000, reason = '')` 支持透传 RFC 6455 状态码（如 `1001` 停机、`4001` 强制下线）；
   - `send()` 遵循频道 `printMessage` 配置控制日志输出。
4. **账号生命周期踢线统一收口**：
   - `accountService.js`（6 处）与 `userDeviceService.js`（6 处）目前共 12 处调用 `disconnectNotificationStreams(...)`；
   - 不在 12 处散落重复追加 `closeWSClients(...)`，而是在 [`notificationService.js`](../src/modules/notification/service/notificationService.js) 的 `disconnectNotificationStreams` 内部（或统一封装的 `disconnectUserRealtimeStreams` 入口）同步联动调用 `closeWSClientsByUser({ uid, clientId, deviceId })`，**一处联动覆盖全部 12 处账号生命周期事件**（禁用、改密、改名、降权、硬删、登出、踢设备）。

---

### 3.5 后续演进：通用一次性短效 Ticket（`POST /auth/ticket`，覆盖 SSE / WebSocket / HTTP 原生下载）

针对浏览器原生发起、**无法携带自定义 `Authorization` / `client-id` Header** 的各类请求（`new EventSource`、`new WebSocket`、`<a download>` 大文件原生下载/导出、`<iframe>` 受控预览等），将原 `stream-ticket` 思路泛化为全站统一的短效票据机制：

1. **适用与禁用边界**：
   - **适用（一次性单用，Redis `GETDEL`）**：WebSocket 握手、原生 `EventSource` 建连、大文件原生下载/导出（流式落盘不爆内存）、一次性受控跳转；
   - **不适用 `GETDEL` 一次即焚**：`<video>` / `<audio>` 分片拖动播放（连续发送多次 `Range: bytes=...`）与多图并发加载，此类场景应继续使用短效预签名 URL（如 MinIO Presigned URL 或绑定 `resourceId` 的 HMAC 签名链接）；
   - **无需使用**：常规 `fetch` / `axios` JSON 接口直接携带 `Authorization` Header 即可。
2. **统一签发接口**：`POST /auth/ticket`（`needAuth: authAuthenticated()`，`ignoreReturnPrint: true`）：
   - 入参：`{ purpose: 'sse' | 'ws' | 'http-download', target: string, resourceId?: string }`（`target` 为频道名或标准化 `routeKey`）；
   - 生成 32 字节 `crypto.randomBytes(32).toString('hex')` 随机票据，写入 Redis Key `auth:ticket:<ticket>`，TTL **30 秒**；
   - 载荷强绑定 `{ uid, uname, clientId, deviceId, purpose, target, resourceId, ip }`（仅存身份与作用域，**不缓存旧权限**）。
3. **三协议统一原子消费与实时 RBAC 校验**：
   - **SSE / WebSocket**：`channelAdmission.js` 在频道配置 `allowStreamTicket: true`（或 `allowTicket: true`）且携带 `?ticket=` 时执行 Redis 原子 `GETDEL`，核对 `purpose` 与 `target === channel` 一致后还原 `req.userInfo`，交由 `AuthEngine` 实时走 `resolveUserAccess()` 与完整 RBAC 校验；
   - **HTTP 原生下载/导出路由**：路由声明 `needAuth: authManage(PERMISSION.XXX, { allowTicket: true })`（同时配 `ignoreSecret: true`），`AuthEngine` 识别 `?ticket=` 后执行同一套原子 `GETDEL` + `purpose === 'http-download'` + `target === routeKey` 核对并注入 `req.actor`（可选比对 `resourceId` 与请求参数防跨资源越权）；
   - **前端断线重连规范**：`EventSource` / `WebSocket` 断线时须先 `close()` 关闭旧实例并重新调 `POST /auth/ticket` 换取新票据（避免原生拿已销毁旧票据死循环触发 `401`）。
4. **收益**：
   - 长效 JWT 永不进入 URL Query、浏览器历史或反向代理访问日志；
   - HTTP 下载/导出、SSE、WebSocket 三类浏览器原生请求 100% 复用同一套签发接口、`GETDEL` 防重放与 `AuthEngine` 实时 RBAC 治理。

---

## 四、防回退自动化守门扩展（[`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js)）

扩展现有全站审计单测，将守门范围从 HTTP 扩展至三协议全覆盖：

1. **扫描 `src/api/sse/*.js` 与 `src/api/sockets/*.js`**：通过 `compileChannelPolicy` 编译每一个已声明频道；
2. **强制校验相同 4 条不变量（直接复用 `AuthEngine` 能力，零重复硬编码）**：
   - 禁止缺失 `needAuth`（Default Deny）；
   - 凡 `mode === 'required'` 且包含 `CLIENT_REQUIRED_PERMISSIONS` 特权客户端的频道，必声明细粒度 `permissions` 或 `conditionalPermissions`；
   - 权限码全部存在于 `ALL_PERMISSION_CODES` 且禁止 `*`；
   - `mode: 'service'` 频道必须具备 `allowCIDR`、`needSecret`、`totpSecret` 或 `serviceCheck` 至少一项防护。

---

## 五、分阶段实施 Checklist

### Phase 1：共享准入管线与类型定义
- [x] **1.1 扩展实时通道类型**：更新 [`types/socketTypes.d.ts`](../types/socketTypes.d.ts)，新增 `RealtimeChannelSecurityConfig`，升级 `SSEChannelConfig` 与 `SocketChannelConfig`。
- [x] **1.2 新增共享准入模块**：创建 [`src/modules/socket/channelAdmission.js`](../src/modules/socket/channelAdmission.js)（实现 `parseRequestUrlSafe`、`compileChannelPolicy` 启动期预编译校验与 `admitChannelRequest` 连接期统一准入管线）。

### Phase 2：`SSEStore` 与 `sseEventApi.js` 薄基座改造
- [x] **2.1 重构 `SSEStore`**：改造 [`src/modules/socket/sseStorage.js`](../src/modules/socket/sseStorage.js) 接入 `channelAdmission.js`，按异常准确返回 `400 / 401 / 403 / 404 / 503`，并新增 `closeAllSSEClients()`。
- [x] **2.2 频道声明式迁移与基座精简**：更新 [`src/api/sse/executor.js`](../src/api/sse/executor.js)（显式声明 `allowCIDR`、`needSecret`、`allowQuerySecret`、`needAuth`）与 [`src/api/sse/notification.js`](../src/api/sse/notification.js)（`needAuth: authAuthenticated()`）；精简 [`src/api/routes/sseEventApi.js`](../src/api/routes/sseEventApi.js) 使 `GET /events` 成为纯 `authPublic()` 协议基座，保留 `POST /events/notification` 向后兼容。

### Phase 3：`WSStore`、`SocketClient` 与 `wsUpgradePlugin` 前置鉴权重构
- [x] **3.1 增强 `SocketClient`**：更新 [`src/core/infra/socketClient.js`](../src/core/infra/socketClient.js) 支持 `actor` / `uid` / `uname` / `clientId` / `deviceId`、`close(code, reason)` 与 `printMessage` 开关。
- [x] **3.2 单例化 `WSStore`**：重构 [`src/modules/socket/wsStorage.js`](../src/modules/socket/wsStorage.js) 为 `WSStore` 单例，接入 `channelAdmission.js`，补齐 `#clientsByUid` 索引、`broadcastWS`、`closeWSClients`、`closeWSClientsByUser` 与 `closeAllWSClients`。
- [x] **3.3 改造 `wsUpgradePlugin` 与 `HttpKernel.onDraining`**：在 [`src/core/http/httpKernel.js`](../src/core/http/httpKernel.js) 新增零宿主依赖的 `onDraining(hook)` 钩子；更新 [`src/api/core/plugins/wsUpgradePlugin.js`](../src/api/core/plugins/wsUpgradePlugin.js) 与 [`src/api/core/plugins/index.js`](../src/api/core/plugins/index.js)，将准入校验前移至 `handleUpgrade()` 之前，拒绝直出 HTTP 状态码并销毁 Socket，补齐畸形 `Host` 安全解析与停机 `503` / `1001` 排水。
- [x] **3.4 账号生命周期踢线统一收口**：在 [`src/modules/notification/service/notificationService.js`](../src/modules/notification/service/notificationService.js) 的 `disconnectNotificationStreams` 内统一联动 `closeWSClientsByUser({ uid, clientId, deviceId })`，一处收口覆盖 `accountService.js` 与 `userDeviceService.js` 全部 12 处账号生命周期断流场景。

### Phase 4：全协议审计守门与单测覆盖
- [x] **4.1 扩展全站审计单测**：更新 [`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js) 纳入 `src/api/sse/*.js` 与 `src/api/sockets/*.js` 严格审计。
- [x] **4.2 新增实时通道集成单测**：新增 [`test/realtimeChannelAuth.test.js`](../test/realtimeChannelAuth.test.js)，真实 HTTP/WS 端到端验证通过：
  - `GET /events` 基座分发、未知频道 `404`、密钥错误 `401`、CIDR 拦截 `403`、`validator` 失败 `400`、`notification` 禁止从 `publicEntry` 绕过；
  - WebSocket `upgrade` 阶段拒绝返回 `401 / 403 / 404`（不升 `101`）、畸形 `Host` 防护、合法连接升 `101` 并注入 `client.getActor()`、按 `uid` 定向推送与精准踢线（`4001`）、停机 `1001` 关闭；
  - 回归通过 [`test/notificationSse.test.js`](../test/notificationSse.test.js)、[`test/httpKernelIsolation.test.js`](../test/httpKernelIsolation.test.js) 及全套 **40 / 40** 隔离单测。

### Phase 5：通用一次性 Ticket 与前端 `SSHExecutor` 加固（跨仓联调）
> 兄弟前端仓清单见 [`node-manage/todo/Todo-RealtimeChannelAuth.md`](../../node-manage/todo/Todo-RealtimeChannelAuth.md)。

- [x] **5.1 实现通用一次性短效 Ticket（`POST /auth/ticket`）**：
  - 在 [`redisDB.js`](../src/core/database/redisDB.js) 新增原子 `getDel(key)`（兼容旧版 Redis 自动回退 Lua `GET+DEL`）；
  - 新增 [`authTicketService.js`](../src/modules/authorization/authTicketService.js) 实现 `issueAuthTicket` / `consumeAuthTicket`（Redis `auth:ticket:<hex>`，30s TTL，绑定 `uid / uname / clientId / deviceId / purpose / target / resourceId / ip`，Redis 熔断/单测自动降级内存原子 pop），并在 [`authApi.js`](../src/api/routes/account/authApi.js) 暴露 `POST /auth/ticket`（`authAuthenticated()` + `ignoreReturnPrint: true`）；
  - 接入 [`authEngine.js`](../src/api/core/authEngine.js)（`allowTicket: true`、`ticketResourceId`、单请求 `anyOf` 防重复消费、`req.authTicket`）、[`rbacAuthPlugin.js`](../src/api/core/plugins/rbacAuthPlugin.js)（HTTP `http-download`）与 [`channelAdmission.js`](../src/modules/socket/channelAdmission.js)（SSE / WS）；
  - 在 [`requestUtil.js`](../src/common/utils/requestUtil.js) 新增 `maskSensitiveUrl` 并在 [`traceAndAccessPlugin.js`](../src/api/core/plugins/traceAndAccessPlugin.js) / [`envelopeCodecPlugin.js`](../src/api/core/plugins/envelopeCodecPlugin.js) 脱敏日志中的 `?ticket=` / `?secret=`；
  - 在 [`sseStorage.js`](../src/modules/socket/sseStorage.js) 新增 `closeSSEClientsByUser` 并在 [`notificationService.js`](../src/modules/notification/service/notificationService.js) 的 `disconnectNotificationStreams` 统一联动，实现账号禁用/登出/降权同步切断 `executor` 等全部用户态 SSE 流；
  - 更新 [`routeTypes.d.ts`](../types/routeTypes.d.ts)、[`socketTypes.d.ts`](../types/socketTypes.d.ts) 与 [`src/api/routes/README.md`](../src/api/routes/README.md)。
- [x] **5.2 收紧 `executor` SSE 频道与升级 `node-manage` `SSHExecutor`**：
  - [`executor.js`](../src/api/sse/executor.js) 彻底移除 `needSecret` / `allowQuerySecret`（`mAou5820.sseEvents`），收紧为 `authManage(PERMISSION.OPS_SYSTEM_READ, { allowTicket: true, ticketResourceId: ({ requestQuery }) => requestQuery?.label })` 并修复多标签页并发连接的 `query.uname` 去重；
  - `node-manage` 同步升级 [`authorizationService.js`](../../node-manage/src/api/authorizationService.js)（新增 `issueTicket`）与 [`SSHExecutor.vue`](../../node-manage/src/components/SSHExecutor.vue)（切换为 `POST /auth/ticket` 换票、`onerror` 立即 `close()` 并重申新票、清理定时器与竞态防护），`npm run build` 构建通过；
  - 扩展 [`test/realtimeChannelAuth.test.js`](../test/realtimeChannelAuth.test.js) 覆盖 `POST /auth/ticket`、TTL 过期、IP 核对、SSE/WS/HTTP 下载三协议 Ticket 鉴权、`GETDEL` 防重放、禁用用户实时吊销与 `executor` 踢线，全套 **40 / 40** 单测通过。
- [x] **5.3 浏览器实测联调验证**：已在 `node-manage` 登录后实测 `/sshExecutor` 页面，实时日志流接入、换票及权限收敛均符合预期。

---

## 六、已确认决策记录

1. **`POST /events/notification` 保持独立路由**：保留 `POST /events/notification` 向后兼容（上游路由层已认证时不重复鉴权），与 `GET /events` 基座共享 `SSEStore` 同一套准入与编译体系。
2. **通用一次性短效 Ticket（Phase 5）**：扩展为统一 `POST /auth/ticket` 机制（覆盖 SSE / WebSocket / HTTP 原生下载，与 `<video>` Range 预签名 URL 明确分工），同步完成 `executor` 频道 RBAC 收紧与 `node-manage` `SSHExecutor.vue` 跨仓升级。
3. **当前状态**：**Phase 1 ~ Phase 5 全部实施完成，全量自动化测试（40 / 40）、`node-manage` 构建及浏览器 `/sshExecutor` 联调实测均已通过**。
