# `node-server` Code-First RBAC 健壮性加固（未知角色启动告警 + 降权精准会话回收）

> 本文档规划 `node-server` 在维持「本地代码声明角色（Code-First）」架构前提下的两项核心健壮性加固：
> 1. 启动期扫描 `user_roles` 中的未知/已删除角色，打印告警日志并通过系统通知通道推送提醒；
> 2. 调整用户角色发生降权时，按 `CLIENT_REQUIRED_PERMISSIONS` 精准回收失去准入资格的客户端会话（替代全端一刀切清空）。
>
> 关联文档：[`Todo-AccountRoleAuth.md`](./Todo-AccountRoleAuth.md)、[`Todo-AdminResetUserPassword.md`](./Todo-AdminResetUserPassword.md)、[`node-manage/todo/Todo-AdminCreateUser.md`](../../node-manage/todo/Todo-AdminCreateUser.md)

---

## 一、改造内容 1：启动期扫描未知角色并发送系统告警通知

### 1. 背景与目标
- `roleConst.js` 为角色唯一真相源，若后续在代码中删除或重命名了某个 `role` 标识，`user_roles` 表中残留的旧绑定会被 `normalizeRoles()` 静默过滤。
- 为避免“改错名或删角色后悄悄丢权而运维不知情”，在启动期主动扫描并上报告警；同时**坚持不自动删库**，防止代码误操作造成历史授权不可逆丢失。

### 2. 具体实现（[`src/modules/account/service/accountService.js`](../src/modules/account/service/accountService.js)）
在 `bootstrapAccountRoles()` 中（完成 `auth.adminUsers` 幂等赋权后）新增孤儿/未知角色扫描逻辑：

1. 调用 `userRoleRep.selectAllUserRoles()` 获取 `user_roles` 全量记录；
2. 过滤出不在 `VALID_USER_ROLES`（[roleConst.js](../src/modules/account/constants/roleConst.js)）中的记录，按 `role` 分组统计：
   - `unknownRoles`: `Array<{ role: string, count: number, uids: number[] }>`；
   - 可选批量查询涉及用户的 `uname`（便于通知文案直观定位受影响账号）。
3. 当 `unknownRoles.length > 0` 时：
   - 打印告警日志：`__log?.warn?.('[AccountRBAC] Detected unknown role(s) in user_roles:', ...)`；
   - 通过 `#api/sockets/notification.js` 的 `pushNotification`（或可注入回调便于单元测试）发送系统通知：
     - `event`: `NOTIFICATION_EVENT.SYSTEM_CONFIG`
     - `title`: `'账号系统检测到未知角色记录'`
     - `message`: 汇总未知角色名、受影响用户数及处理指引（「运行时已自动过滤并回落为默认权限，请核查 roleConst.js 并在管理后台确认或重新保存对应用户角色以清理残留」）
     - `extra`: `{ level: NOTIFICATION_LEVEL.WARN, component: 'account-rbac', unknownRoles }`
     - `createBy`: `'AccountRBAC'`
   - 全程包裹 `try / catch`（或 `.catch()`），确保通知通道异常时**绝不阻塞服务启动**。
4. `bootstrapAccountRoles()` 返回值扩展为 `{ granted, adminCount, unknownRoles }`，方便启动日志记录与单元测试断言。

> **启动时机说明**：`bootstrapAccountRoles()` 运行于 [`src/bootstrap/index.js`](../src/bootstrap/index.js) 的 `runPreServerBootstraps()` 阶段，此时 SQLite 已就绪，调用 `pushNotification` 可可靠持久化至通知表（客户端上线后可通过增量 `lastId` 补拉到该告警，运维 MCP `ops_list_notifications` 也可直接查到）。

---

## 二、改造内容 2：角色降权按 `CLIENT_REQUIRED_PERMISSIONS` 精准回收会话

### 1. 背景与现状问题
- 当前 [`accountService.js`](../src/modules/account/service/accountService.js) 的 `updateUserRoles()` 在检测到用户失去 `PERMISSION.MANAGE_ACCESS` 时，直接调用 `deleteTokenByUid(uid)` 清空该用户在**全部客户端**的登录 Token，会误伤 `node-todo`、`magic-book`、`node-anime`、`node-media` 等普通业务端的正常登录态，且未同步清理 `user_devices.token_hash`。
- [`permissionConst.js`](../src/modules/account/constants/permissionConst.js) 已维护 `CLIENT_REQUIRED_PERMISSIONS` 作为特权客户端准入的单一真相源，可直接复用为精准回收依据。

### 2. 具体实现（[`src/modules/account/service/accountService.js`](../src/modules/account/service/accountService.js)）
1. 在 `updateUserRoles(targetUid, rawRoles)` 中，事务更新 `user_roles` 并清理 `userAccessCache` / `apiTokenCache` 后：
   - 遍历 `Object.entries(CLIENT_REQUIRED_PERMISSIONS)`：
     ```js
     const revokedClients = [];
     for (const [clientId, requiredPerms] of Object.entries(CLIENT_REQUIRED_PERMISSIONS)) {
         const hadAccess = hasAllPermissions(previousAccess.permissions, requiredPerms);
         const stillHasAccess = hasAllPermissions(resolved.permissions, requiredPerms);
         if (hadAccess && !stillHasAccess) {
             revokedClients.push(clientId);
         }
     }
     ```
   - 对每个 `clientId` 调用 `revokeUnifiedClientSessions(uid, clientId, { keepCurrent: false, removeDevices: false })`（见 [`userDeviceService.js`](../src/modules/account/service/userDeviceService.js)）：
     - 仅销毁该 `clientId` 下该用户的活跃 Redis/内存 Token，并同步将其 `user_devices` 对应记录的 `token_hash` 置空；
     - 其他普通客户端（如 `magic-book-*`、`client-anime`、`client-media`、`client-account`）的活跃会话保持不受影响；
     - 单项回收失败时记录 `__log?.warn`，不影响角色更新主结果。
2. 子功能权限（如 `media:inside`）失去时**不删除**对应客户端 Token，继续由 `authorizationFilter` 实时返回 `403` 完成平滑降级；PAT 继续沿用 `apiTokenService.verifyApiToken()` 的运行时权限交集裁切。

---

## 三、验收与校验 Checklist

- [x] **1.1** 更新 `src/modules/account/service/accountService.js` 的 `bootstrapAccountRoles()`：增加 `user_roles` 未知角色扫描、`__log.warn` 日志与 `pushNotification` 系统告警推送（不自动删库、异常不阻塞启动），返回 `unknownRoles` 统计。
- [x] **1.2** 更新 `src/modules/account/service/accountService.js` 的 `updateUserRoles()`：改为遍历 `CLIENT_REQUIRED_PERMISSIONS` 对失去准入资格的 `clientId` 调用 `revokeUnifiedClientSessions(uid, clientId, { keepCurrent: false })` 精准回收会话与设备 `token_hash`。
- [x] **1.3** 在 `test/accountRbacAuth.test.js`（或 `test/accountPortalApi.test.js`）补充单元测试：
  - 模拟 `user_roles` 存在未知角色（如 `legacy_ghost_role`），断言 `bootstrapAccountRoles()` 正确识别并触发告警通知回调，同时保留原表记录不误删、运行时仍自动回落为 `['user']`；
  - 模拟管理员同时登录 `client-manage` 与 `client-anime`/`magic-book-pwa`，将其降级为 `['user']` 后，断言仅 `client-manage` 会话被销毁且其设备 `token_hash` 已清空，而 `client-anime` 与 `magic-book-pwa` 会话依然有效。
- [x] **1.4** 运行全部账号与权限单元测试套件确认 100% 通过。
