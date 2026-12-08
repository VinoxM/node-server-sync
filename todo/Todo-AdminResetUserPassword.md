# `node-server` 管理员重置非管理员用户密码接口设计方案

> 本文档规划在 `node-server` 中新增仅供管理员调用的「重置非管理员用户密码」接口，补齐私有自托管生态在关闭自助注册与无外部找回通道后的账号密码恢复闭环。  
> 关联前端待办：[`node-manage/todo/Todo-AdminCreateUser.md`](../../node-manage/todo/Todo-AdminCreateUser.md)  
> 关联既有账号方案：[`Todo-AccountPortal.md`](./Todo-AccountPortal.md)、[`Todo-AccountRoleAuth.md`](./Todo-AccountRoleAuth.md)

---

## 一、背景与安全边界

1. **业务背景**：
   - `POST /auth/register` 已收口为仅内网 `client-manage` 管理员建号并生成 12 位一次性随机初始密码；
   - `POST /auth/resetPassword` 已收口为仅 `client-account` 已登录用户修改本人密码；
   - 当普通用户遗忘密码或丢失初始密码时，需要管理员通过内网后台为其重置为新的 12 位一次性随机密码并强制注销其全端登录会话。
2. **核心防越权原则**：
   - 仅允许内网 `client-manage` 的 `admin` 管理员（且具备 `user:manage` 权限）调用；
   - **严禁重置任何管理员账号（含调用者本人及其他 `admin` 角色用户）的密码**，所有角色判定必须以数据库实时角色为准（不依赖缓存）；
   - 生成的一次性临时密码**仅在本次响应中返回一次**，开启 `ignoreReturnPrint: true`，严禁写入应用日志或以明文落库。

---

## 二、接口契约与实现规划

### 1. 路由定义（[`src/api/routes/account/authApi.js`](../src/api/routes/account/authApi.js)）

- **路径**：`POST /auth/admin/resetUserPassword`
- **防护组合**（复用管理员写操作鉴权对象 `needAdminUserManageAuth`）：
  ```js
  const needAdminUserManageAuth = Object.freeze({
      clients: Object.freeze([NEED_AUTH_CLIENT.MANAGE]),
      roles: Object.freeze([USER_ROLE.ADMIN]),
      permissions: Object.freeze([PERMISSION.USER_MANAGE])
  });
  ```
  - `allowCIDR`（仅允许内网网段）
  - `needSecret`（`mAou5820.authorization`）
  - `needAuth: needAdminUserManageAuth`
  - `ignoreReturnPrint: true`（防一次性明文密码打印至日志）
- **入参校验**：
  - `preCheck: req => checkBodyKeysNotBlank(req, ['uid'])`
  - 请求体：`{ uid: number }`（按不可变主键定位目标用户）
- **成功响应 `data`**：
  ```json
  {
    "uid": 12,
    "uname": "alice",
    "temporaryPassword": "Ab3...（12位去混淆一次性随机密码）"
  }
  ```

### 2. Service 层实现（[`src/modules/account/service/accountService.js`](../src/modules/account/service/accountService.js)）

新增 `resetUserPasswordByAdmin(operatorUid, targetUid)`：

1. **参数与目标用户校验**：
   - 校验 `targetUid` 为合法正整数（否则 `400`）；
   - 若 `Number(operatorUid) === uid`，直接拒绝（`403 Forbidden: cannot reset your own password via admin endpoint.`）；
   - 调用 `accountRep.selectById(uid)` 查询目标用户，不存在返回 `404 User not found.`。
2. **目标非管理员实时校验**：
   - 实时读取数据库角色：`const dbRoles = await userRoleRep.selectRolesByUid(uid)`，经 `normalizeRoles(dbRoles)` 规范化；
   - 若 `roles.includes(USER_ROLE.ADMIN)`，直接抛出 `403 Forbidden: cannot reset password of an admin user.`。
3. **生成并更新密码**：
   - 复用 [`accountService.js`](../src/modules/account/service/accountService.js) 已有纯函数：
     - `const temporaryPassword = generateInitialPassword(12);`
     - `const passwordHash = hashClientPassword(temporaryPassword);`
   - 调用 `accountRep.updatePasswordByUname(user.uname, passwordHash)`（校验影响行数 `=== 1`）。
4. **全端会话清理与审计日志**：
   - 立即清理目标用户在全端的全部活跃登录态：
     - `await deleteTokenByUid(uid);`
     - `await clearAllDeviceTokensForUid(uid);`
   - 默认行为与用户自助改密 `/auth/resetPassword` 一致（仅清登录会话，不默认吊销已签发 PAT）；
   - 记录脱敏审计日志：`__log?.info?.('[AccountAdmin] Admin reset non-admin user password', { operatorUid, targetUid: uid, targetUname: user.uname })`（绝不包含密码）。
5. **返回结果**：
   - `{ uid, uname: user.uname, temporaryPassword }`。

---

## 三、验收与校验 Checklist

- [x] **1.1** 在 `src/modules/account/service/accountService.js` 实现 `resetUserPasswordByAdmin(operatorUid, targetUid)`，包含参数校验、禁止自重置、数据库实时角色校验（拒绝 `admin`）、12 位一次性随机密码生成与客户端同款哈希入库、全端会话清空及脱敏审计日志。
- [x] **1.2** 在 `src/api/routes/account/authApi.js` 注册 `POST /auth/admin/resetUserPassword`（配置 `allowCIDR`、`needSecret`、`needAuth` 限 `MANAGE` + `ADMIN` + `USER_MANAGE`、`ignoreReturnPrint: true`）。
- [x] **1.3** 在 `test/accountPortalApi.test.js` 补充完整单元测试：
  - 断言路由配置含 `allowCIDR`、`ignoreReturnPrint: true` 及 `clients: [MANAGE]` / `roles: [ADMIN]` / `permissions: [USER_MANAGE]`；
  - 断言重置普通用户成功并返回 12 位合规临时密码，旧会话全部失效，且用新密码经 `hashClientPassword` 可正常调用 `userLogin` 登录；
  - 断言重置其他 `admin` 用户返回 `403`；
  - 断言管理员重置自己返回 `403`；
  - 断言重置不存在的 `uid` 返回 `404`。
- [x] **1.4** 运行全部账号与权限相关单元测试套件（`accountPortalApi`、`accountRbacAuth`、`unifiedDeviceAuth`、`magicBookTodoMcp`、`magicBookDeviceSession`、`opsMcp`）确认 100% 通过。
- [ ] **1.5** 与 `node-manage` 联调验证端到端「管理员重置密码 → 复制一次性密码 → 用户登录 `node-account` 并自助改密」流程。
