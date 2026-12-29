# 设备活跃 IP 刷新与在线会话展示修复方案 (`node-server` / `node-account`)

> **创建时间**：2026-12-29  
> **最后更新**：2026-12-29  
> **文档状态**：已完成（单测与实机联调验证均通过）  
>
> 本文档记录 `vsc-magic-book-todo`（及所有业务客户端）调用同步接口后，`node-account` 设备会话页面 IP 不更新的根因分析与修复待办。  
> 结论：**异步刷新链路落库不完整 + 展示合并优先级错误**；同时明确 **IP 不参与鉴权**（`decodeAuthorization` 保持现状，不做 IP 强校验），仅作为审计/展示字段。

---

## 一、问题现象与根因

### 1. 现象
- VS Code 扩展 `vsc-magic-book-todo` 调用 `/magic-book/sync/pull`、`/magic-book/sync/push`、`/magic-book/todo/snapshot`、`/magic-book/todo/import` 后；
- `node-account`「登录会话与设备」页面中，该设备的 `lastActiveAt` 会刷新，但 `IP` 一直停留在登录时地址。

### 2. 根因（共 5 点）

1. **展示层优先级错误（主因）**：`src/modules/account/service/userDeviceService.js` `listUnifiedUserSessions` 在线会话合并规则为：
   ```js
   loginIp: s.loginIp || dev?.lastLoginIp || null,
   ```
   - `s.loginIp` 来自 JWT payload 的 `loginIp`（`accountService.js` 登录时写入，签发后不可变）；
   - 只要在线且 JWT 含 `loginIp`，永远遮蔽 `user_devices.last_login_ip` 的最新值；
   - `lastActiveAt` 来自 `authorizationStore` 实时活跃分（`_touch` / Redis ZSET score），所以“活跃时间在变、IP 不变”。
2. **同步路径 touch 未携带 IP**：`syncService.js:327`、`todoService.js:446`、`vaultService.js:505` 调用 `touchDeviceActiveTime(uid, deviceId)` 未传 `loginIp`（也未传 `clientId`），而 `userDeviceRep.updateActiveTime` 是 `last_login_ip = COALESCE(?, last_login_ip)`，只会更新 `last_active_time`，不会更新 IP。
3. **仅靠 authEngine 兜底刷新 IP**：`authEngine.js:744-748`（required 模式鉴权通过后）才会带 `clientId` + `authReqCtx.realIp` 调用 touch；若 `actor.deviceId` 为空（旧 Token 无 `deviceId`、或 PAT 鉴权）则完全跳过。
4. **内存节流不跨实例**：`userDeviceService.js:15` `TOUCH_THROTTLE_MS = 60 * 1000` + 进程内 `lastTouchedMap`，多实例/重启后节流状态不共享，且 1 分钟内重复同步不更新 IP。
5. **字段语义混淆**：`loginIp`（登录时 IP）与 `lastActiveIp`（最近活跃 IP）共用同一展示字段，前端 `DeviceSessionCard.vue:100` 只展示 `item.loginIp`。

---

## 二、修复目标与约束

### 1. 目标
- **展示正确**：在线会话页面展示“最近活跃 IP”，设备表 `last_login_ip` 被刷新后在页面可见；登录 IP 仍可保留为审计信息。
- **落库完整**：所有业务请求（含同步接口、事务提交后 touch）在刷新活跃时间时，统一按需刷新 IP。
- **旧会话兼容**：JWT 无 `deviceId` 的旧 Token 也能正确刷新对应设备活跃 IP（通过已登记设备白名单校验，不扩大信任面）。
- **多实例可扩展**：活跃时间/IP 节流不再只依赖单进程内存（可接受降级为单进程，但需明确并记录）。
- **不改变安全模型**：**不**在 `decodeAuthorization` 增加 IP 一致性校验；IP 变化仅作为审计/风险信号，不直接拒绝请求。

### 2. 非目标（明确不做）
- 不将 IP 作为鉴权因子或设备绑定因子（IP 动态变化、NAT 共享、代理链路会导致大量误杀）；
- 不改动 `device-id` 严格绑定逻辑（`authorizationService.js:233` 现状保留）；
- 不把 JWT 里的 `loginIp` 删除（历史 Token 与审计仍需要）。

---

## 三、详细修改方案

### Phase 1: 展示层合并优先级修复（`node-server`）

1. **`listUnifiedUserSessions` 在线会话字段合并**（`src/modules/account/service/userDeviceService.js:390-398`）：
   - `loginIp` 改为优先设备表实时值：
     ```js
     loginIp: dev?.lastLoginIp || s.loginIp || null,
     ```
   - 可选新增 `issuedIp: s.loginIp || null`（保留登录时 IP 供审计/前端详情展开），避免语义丢失。
   - 同步评估 `userAgent` 合并顺序（当前 `s.userAgent || dev?.lastUserAgent`，同理建议 `dev?.lastUserAgent || s.userAgent`，与 IP 语义一致）。
2. **离线设备分支无需改动**（已使用 `dev.lastLoginIp`）。
3. **兼容性**：响应仍保留 `loginIp` 字段名，旧前端无需改造即可看到更新后的 IP。

### Phase 2: 同步路径补齐 IP 刷新（`node-server`）

1. **明确请求上下文透传**：
   - 在 `src/api/routes/magicBook/syncApi.js`、`todoApi.js`、`vaultApi.js` 路由层提取 `getRequestRealIp(req)`、`req.userInfo?.clientId`、`req.userInfo?.deviceId`；
   - 透传给 `pushChanges` / `importTodoBatch` / `saveOrUpdateEnvelope` 等 service（或统一由路由层在 `callback` 返回后调用 `touchDeviceActiveTime`）。
2. **替换现有无 IP 的 touch 调用**：
   - `src/modules/magicBook/service/syncService.js:327`
   - `src/modules/magicBook/service/todoService.js:446`
   - `src/modules/magicBook/service/vaultService.js:505`
   - 改为 `touchDeviceActiveTime(uid, deviceId, { clientId, loginIp: realIp })`（保留事务提交后再 touch，避免跨库事务）。
3. **`pull` / `snapshot` 路径补 touch**：确认 `/magic-book/sync/pull`、`/magic-book/todo/snapshot` 已由 authEngine 统一 touch；如路由 `touchDevice` 被禁用或走 optional 分支，需补齐。
4. **`userDeviceRep.updateActiveTime`**：保持 `last_login_ip = COALESCE(?, last_login_ip)`（空值不覆盖）；
   - 仅当 `loginIp` 为有效 IP 时传入；
   - `realIp === 'Unknown'` 时不传（避免把 `'Unknown'` 写入）。

### Phase 3: 旧 Token / PAT / 节流治理（`node-server`）

1. **旧 Token 无 `deviceId` 的兜底**：
   - `authEngine.js:744`（及 `:311`）处，当 `actor.deviceId` 为空时，从请求头 `getRequestDeviceId(req)` 取 `device-id`；
   - 先查 `userDeviceRep.selectByUidAndDeviceId(uid, headerDeviceId)` 确认属于该用户已登记设备，再 touch；
   - 校验失败则不 touch（不引入新的越权面）。
2. **PAT 路径**：PAT `actor.deviceId` 为空且无设备白名单，维持不 touch；如需统计活跃，另记录 `user_api_tokens.last_used_time/ip`（已有 `apiTokenService` 节流，不复用设备表）。
3. **节流策略**：
   - 短期：保留 `TOUCH_THROTTLE_MS = 60s`，在文档注释中明确“进程内节流，多实例下由各实例独立刷新，结果等价（均写最新 IP/时间）”；
   - 可选长期：若要求精确限流，迁至 Redis `SET key NX EX 60` 级节流（与 `apiTokenService` 风格一致），注意无 Redis 的本地 sqlite profile 自动降级内存 Map。
4. **`authEngine` touch 调用改为 `void ... .catch()` 或保持现有不 await**，确认不会阻塞请求且异常仅告警。

### Phase 4: 前端语义对齐（`node-account`）

1. `src/components/DeviceSessionCard.vue:100`：
   - 展示 `item.loginIp`（服务端已改为最近活跃 IP）或同时支持 `item.lastActiveIp || item.loginIp`；
   - 若服务端新增 `issuedIp`，在详情展开区展示「登录 IP」与「最近活跃 IP」两项，避免混淆。
2. `SessionsView.vue` 无需结构改造，仅确认字段映射与空值隐藏逻辑。
3. 可选：`node-account` 刷新会话列表时无需特殊处理（`/auth/sessions/list` 每次实时合并）。

### Phase 5: 测试与验证

1. **`node-server` 单测**：
   - `test/unifiedDeviceAuth.test.js`：补充用例——(a) `listUnifiedUserSessions` 中设备表 IP 优先于 JWT `loginIp`；(b) 同步 push 事务后 `last_login_ip` 被刷新；(c) JWT 无 `deviceId` 但请求头 `device-id` 合法时仍能 touch；(d) `loginIp` 为空/`Unknown` 时保留旧 IP。
   - 补充节流测试：60s 内重复 touch 不重复写库（`resetTouchThrottleForTest` 已存在）。
2. **`node-account`/扩展联调**：
   - `vsc-magic-book-todo` 在换网/VPN 后触发同步（pull/push/import/snapshot），确认 `node-account` `/sessions` 页面 IP 在节流窗口后更新；
   - 确认 `lastActiveAt` 与 `IP` 同步刷新，且登录 IP 审计信息不丢失；
   - 确认改 `device-id` 请求头仍返回 401（`device-id` 绑定未被破坏）。
3. **安全回归**：
   - 确认 `decodeAuthorization` 未引入 IP 比对；
   - 确认伪造 `x-forwarded-for` 仅在可信反代剥离/覆盖的前提下生效（现有 `getRequestRealIp` 逻辑不变）。

---

## 四、实施 Checklist

### Phase 1: 展示合并优先级（`node-server`）
- [x] **1.1** `userDeviceService.listUnifiedUserSessions` 在线会话 `loginIp` 改为 `dev?.lastLoginIp || s.loginIp || null`。
- [x] **1.2** 可选新增 `issuedIp: s.loginIp || null` 并在文档/类型注释说明字段语义。
- [x] **1.3** 同步评估 `userAgent` 合并优先级（已改为 `dev?.lastUserAgent || s.userAgent`）。

### Phase 2: 同步路径补齐 IP 刷新（`node-server`）
- [x] **2.1** `syncService.js` / `todoService.js` / `vaultService.js` 的 touch 传入 `clientId` + `loginIp`（由路由层从 `req` 提取并透传）。
- [x] **2.2** 同步路由 `/magic-book/sync/push`、`/magic-book/todo/import`、`/magic-book/vault/import` 透传 `getRequestRealIp(req)`。
- [x] **2.3** 校验 `loginIp` 合法性：`'Unknown'`/空值不写入（`touchDeviceActiveTime` 内统一清洗，保持 `COALESCE` 语义）。
- [x] **2.4** 复核 `/magic-book/sync/pull`、`/magic-book/todo/snapshot` 的 authEngine touch 路径未被禁用（required 模式鉴权后统一 touch）。

### Phase 3: 旧 Token / PAT / 节流（`node-server`）
- [x] **3.1** `authEngine.js` 两处 touch 改为调用 `resolveTouchDeviceId`：`actor.deviceId` 为空时从请求头 `device-id` 回退，并校验已登记设备归属。
- [x] **3.2** 明确 PAT 不 touch 设备表（touch 条件收口为 `actor.isUser`，PAT 仅走 `user_api_tokens` 的 last_used 逻辑）。
- [x] **3.3** 记录 `TOUCH_THROTTLE_MS` 多实例行为（已补充注释；当前评估结论为暂不迁移 Redis，保留进程内 Map）。
- [x] **3.4** touch 异常仅 `warn` 日志，确保不阻塞主请求（沿用现有 catch 处理）。

### Phase 4: 前端展示语义（`node-account`）
- [x] **4.1** `DeviceSessionCard.vue` 支持 `lastActiveIp || loginIp`（主行展示最近活跃 IP）。
- [x] **4.2** 详情区新增「登录 IP」，与最近活跃 IP 区分（`issuedIp` 与当前 IP 不同时展示）。

### Phase 5: 测试与联调
- [x] **5.1** `node-server` 补充 `unifiedDeviceAuth` 与 `magicBookTodoVscode` 单测（合并优先级、同步刷新 IP、旧 Token 回退、`Unknown` 不覆盖），已通过。
- [x] **5.2** `vsc-magic-book-todo` 换 IP 后触发同步联调验证（用户已于 2026-12-29 实机验证符合预期）。
- [x] **5.3** 安全回归：`device-id` 篡改仍 401（现有用例通过）；`decodeAuthorization` 未引入 IP 校验；`x-forwarded-for` 可信代理前提说明见上方方案。

---

## 五、相关文件索引

| 文件 | 作用 |
| :--- | :--- |
| `src/modules/account/service/userDeviceService.js` | `touchDeviceActiveTime`（:174）、`listUnifiedUserSessions`（:341/:396） |
| `src/modules/account/repository/userDeviceRep.js` | `updateActiveTime`（:104）SQL |
| `src/api/core/authEngine.js` | 鉴权后 touch（:311、:744） |
| `src/modules/magicBook/service/syncService.js` | push 事务后 touch（:327） |
| `src/modules/magicBook/service/todoService.js` | todo 导入后 touch（:446） |
| `src/modules/magicBook/service/vaultService.js` | vault 导入后 touch（:505） |
| `src/common/utils/requestUtil.js` | `getRequestRealIp`（:33）、`getRequestDeviceId`（:135） |
| `src/modules/authorization/authorizationStore.js` | 会话活跃分 `_touch`（:145）、Redis ZSET score |
| `src/modules/authorization/authorizationService.js` | `decodeAuthorization`（:220，保持不校验 IP） |
| `vsc-magic-book-todo/src/api/httpClient.ts` | 请求头 `device-id` 注入 |
| `node-account/src/components/DeviceSessionCard.vue` | IP 展示（:100） |

---

## 六、实施记录（2026-12-29）

### 1. 代码修改清单
- **`node-server`**
  - `src/modules/account/service/userDeviceService.js`：
    - 新增 `resolveTouchDeviceId(uid, actorDeviceId, headerDeviceId)`（旧 Token 无 `deviceId` 时回退 `device-id` 请求头并按用户设备白名单校验）；
    - `touchDeviceActiveTime` 清洗 `loginIp`（空值/`Unknown` 转 `null`，不覆盖旧 IP）并补充进程内节流注释；
    - `listUnifiedUserSessions` 在线会话 `loginIp` 改为 `dev?.lastLoginIp || s.loginIp || null`，新增 `issuedIp`（保留 JWT 登录时 IP），`userAgent` 改为 `dev?.lastUserAgent || s.userAgent`。
  - `src/api/core/authEngine.js`：两处 touch 改走 `resolveTouchDeviceId`，旧 Token 可回退请求头 `device-id`；touch 仅针对 `actor.isUser`（PAT 不触达设备表）。
  - `src/modules/magicBook/service/syncService.js`、`todoService.js`、`vaultService.js`：push/import 事务提交后 touch 支持 `touchMeta: { clientId, loginIp }`。
  - 路由 `src/api/routes/magicBook/syncApi.js`、`todoApi.js`、`vaultApi.js`：提取 `req.userInfo.clientId` 与 `getRequestRealIp(req)` 并透传 `touchMeta`。
- **`node-account`**
  - `src/components/DeviceSessionCard.vue`：主行 IP 支持 `lastActiveIp || loginIp`；详情区在 `issuedIp` 与当前 IP 不同时展示「登录 IP」。

### 2. 自动化验证结果
- `node-server`：`node --check` 全部修改文件通过；
- `node-server` 单测通过：
  - `test/unifiedDeviceAuth.test.js`（含设备表 IP 优先、`issuedIp`、`Unknown` 不覆盖、`resolveTouchDeviceId` 回退/白名单）
  - `test/magicBookTodoVscode.test.js`（含 push / todo import 刷新 `last_login_ip`）
  - `test/accountPortalApi.test.js`、`test/authEnginePipeline.test.js`、`test/httpPatAuth.test.js`、`test/magicBookDeviceSession.test.js`
- `node-account`：`npm test`（15/15）与 `npm run check`（vite build）通过。

### 3. 联调验证结果
- **2026-12-29** 用户实机验证通过：`vsc-magic-book-todo` 触发同步后，`node-account` `/sessions` 页面设备 IP 按预期刷新，且「登录 IP」审计信息保留，行为符合设计预期。
