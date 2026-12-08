# `node-server` 账号生命周期治理（禁用/启用、硬删除、改登录名）与展示昵称方案

> 本文档规划 `node-server` 账号体系的完整生命周期与资料治理能力：
> 1. `auth_user` 重表迁移升级为 `INTEGER PRIMARY KEY AUTOINCREMENT`（从根源杜绝硬删除后的 UID 复用串号），同时新增 `nickname`、`status`、`disabled_at` 字段；
> 2. **管理员能力（`node-manage` 专属）**：禁用/启用用户、修改非管理员登录名（强踢全端会话，保留原密码与 PAT 密钥）、硬删除非管理员用户（先清外围 3 库再硬删 `account` 库，幂等防孤儿）；
> 3. **用户自助能力（`node-account` 专属）**：修改个人展示昵称 `nickname`，全端 `/auth/checkAuth` 平滑返回 `nickname` 与 `displayName`；
> 4. **安全收口**：`resolveUserAccess` 统一校验账号存在性与启用态、`bootstrapAccountRoles` 仅冷启动兜底防释放用户名被重启误提权、`resetPassword` 底层改为按 `uid` 更新密码。
>
> 关联前端待办：
> - [`node-manage/todo/Todo-UserLifecycleManage.md`](../../node-manage/todo/Todo-UserLifecycleManage.md)
> - [`node-account/todo/Todo-AccountProfileNickname.md`](../../node-account/todo/Todo-AccountProfileNickname.md)
> - 客户端展示名同步：`magic-book` / `node-todo` / `vsc-magic-book-todo` / `node-anime` / `node-media` 各自 `todo/Todo-DisplayNameSync.md`

---

## 一、数据库结构升级与迁移（`account` 库）

### 1. 目标表结构（[`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml)）

```sql
CREATE TABLE auth_user (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uname` varchar(50) NOT NULL,
  `nickname` varchar(50) DEFAULT NULL,
  `password` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'active',
  `disabled_at` datetime DEFAULT NULL,
  `update_time` datetime,
  `create_time` datetime NOT NULL,
  CONSTRAINT `idx_uname` UNIQUE (`uname`)
);
CREATE INDEX `idx_auth_user_status` ON auth_user(`status`);
```

### 2. 迁移脚本（`resource/execution/<timestamp>/account_auth_user_rebuild.sort_1.sql`）

参考既有重表先例 [`anime_rss_result_add_autoincrement.sort_1.sql`](../resource/execution/20261012_000000/anime_rss_result_add_autoincrement.sort_1.sql)，采用标准 SQLite 重表步骤：
1. `ALTER TABLE auth_user RENAME TO auth_user_old;`
2. 按新 DDL 创建含 `PRIMARY KEY AUTOINCREMENT`、`nickname`、`status`、`disabled_at` 的 `auth_user`；
3. `INSERT INTO auth_user (id, uname, nickname, password, status, disabled_at, update_time, create_time) SELECT id, uname, uname, password, 'active', NULL, update_time, create_time FROM auth_user_old ORDER BY id;`
   - 存量用户迁移时同步将 `nickname` 初始化为 `uname`，与新建用户默认行为完全一致；
   - SQLite 回灌后会自动将 `sqlite_sequence` 推进至当前 `MAX(id)`，保证后续即便硬删除最后一条用户记录，新用户 `id` 也严格单调递增、**永不复用**；
4. `DROP TABLE auth_user_old;`
5. 创建索引 `idx_auth_user_status`。

---

## 二、核心鉴权与安全底座加固

### 1. 账号状态与字符校验规范（`src/modules/account/constants/accountConst.js` 或 `roleConst.js`）
- `USER_STATUS = Object.freeze({ ACTIVE: 'active', DISABLED: 'disabled' })`
- **登录名 `uname` 严格白名单校验 `normalizeAndValidateUname(raw)`**（**「创建用户」与「修改登录名」共用**，不限制 `/auth/login` 以兼容历史账号）：
  - 先 `trim()`，必须匹配 `^[a-zA-Z0-9][a-zA-Z0-9_]{1,49}$`（长度 `2~50` 位，字母或数字开头，仅允许字母、数字与下划线 `_`）；
  - 唯一性校验在「创建用户」与「修改登录名」均采用**不区分大小写判重**（`LOWER(uname) = LOWER(?)`）。
- **展示昵称 `nickname` 校验 `normalizeAndValidateNickname(raw, fallbackUname)`**：
  - 先 `trim()`，空字符串或 `null`/`undefined` 表示重置为默认展示名（回填为当前 `fallbackUname`，即 `uname`）；
  - 非空时长度 `1~32` 位，允许中文、英文、数字、普通词间空格与常见符号；
  - 禁止控制字符、零宽字符与双向排版控制字符：`/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\ufeff]/`；
  - **新建用户默认策略**：`createAccountByAdmin` / `accountRep.insertOne` 插入 `auth_user` 时，默认将 `nickname` 设为与 `uname` 一致（`nickname` 列宽 `varchar(50)` 与 `uname` 等长，不截断）。

### 2. `resolveUserAccess(uid)` 实时回填账号存在性、状态与最新名称（[`rbacService.js`](../src/modules/account/service/rbacService.js)）
- 在 30s 缓存条目中同步查询 `auth_user` 的 `{ id, uname, nickname, status }`：
  - 返回 `{ uid, exists, status, isActive, uname, nickname, displayName, roles, permissions, hasWildcard, isAdmin }`（其中 `displayName = nickname || uname || ''`）；
  - 当账号被修改昵称、修改登录名、禁用/启用或硬删除时，立即调用 `invalidateUserAccessCache(uid)`。
- **鉴权拦截统一收口**：
  - **[`authorizationFilter.js`](../src/api/filters/authorizationFilter.js)**：
    - `!access.exists` → 抛出 `401`（`Permission denied.`）；
    - `!access.isActive`（`status === 'disabled'`）→ 抛出 `403`（`Account is disabled.`）；
    - 回填 `req.userInfo = { ...userInfo, uname: access.uname, nickname: access.nickname, displayName: access.displayName, status: access.status, roles: access.roles, permissions: access.permissions }`。
  - **[`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) `verifyApiToken()`**：
    - 当 `!access.exists || !access.isActive` 时直接返回 `null`（被禁用用户的存量 PAT 在禁用期间立即失效，恢复启用后无需重签即可恢复可用；被硬删用户的 PAT 已被一并清空且彻底失效）。
  - **[`accountService.js`](../src/modules/account/service/accountService.js) `userLogin()`**：
    - 校验 `user.status !== USER_STATUS.ACTIVE` 时明确拒绝登录（`403 Account is disabled.`），不签发 Token。

### 3. `bootstrapAccountRoles()` 冷启动防提权加固
- 现状问题：硬删除或管理员改名会释放旧 `uname`，若重启仍无条件按 `auth.adminUsers` 提权，后续重名新建账号可能被自动授予 `admin`。
- 加固策略：`bootstrapAccountRoles()` 先查询当前 `adminCount`（`userRoleRep.countUsersWithRole(USER_ROLE.ADMIN)`），**仅当 `adminCount === 0`（首次冷启动尚无管理员）时才按 `auth.adminUsers` 授予初始管理员**；系统已有管理员时不再按用户名自动提权（仅执行未知角色巡检告警）。

### 4. `resetPassword` 底层改按 `uid` 查改
- [`accountRep.js`](../src/modules/account/repository/accountRep.js) 新增 `updatePasswordById(uid, password)`、`selectByIdWithPassword(uid)`、`selectByUnameIgnoreCase(uname, excludeUid)`、`updateNicknameById(uid, nickname)`、`updateUnameById(uid, newUname)`、`updateStatusById(uid, status, disabledAt)`、`deleteById(uid, tx)`。
- [`authApi.js`](../src/api/routes/account/authApi.js) 的 `POST /auth/resetPassword` 改按 `req.userInfo.id` 执行密码验证与更新，彻底解耦 `uname`。

---

## 三、新增与升级接口规范

### 1. 查询接口响应兼容扩展
- **`POST /auth/checkAuth`**（全端共享）：返回 `{ uid, uname, nickname, displayName, roles, permissions }`（保留 `uname` 为登录名，新增 `nickname` 与 `displayName`，100% 向后兼容旧客户端）。
- **`POST /auth/account/detail`**（`node-account`）：新增 `nickname`、`displayName`、`status`。
- **`POST /auth/admin/users`**（`node-manage`）：每项用户记录新增 `nickname`、`displayName`、`status`、`disabledAt`。

### 2. 用户自助修改展示昵称：`POST /auth/account/profile`
- **鉴权**：`needSecret` + `needAuth: { clients: [NEED_AUTH_CLIENT.ACCOUNT] }`（仅 `node-account` 调用）。
- **入参**：`{ nickname: string | null }`（允许传 `''` 或 `null` 将昵称重置为当前登录名 `uname`；非空时长度 `1~32`，禁止 `/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\ufeff]/`）。
- **行为**：更新 `auth_user.nickname` 与 `update_time` → `invalidateUserAccessCache(uid)` → 返回 `{ uid, uname, nickname, displayName }`。
- **影响**：**不修改登录名、不重签 JWT、不踢下线、不影响 PAT**。

### 3. 管理员禁用 / 启用用户：`POST /auth/admin/setUserStatus`
- **鉴权**：`allowCIDR` + `needSecret` + `needAuth: { clients: [MANAGE], roles: [ADMIN], permissions: [USER_MANAGE] }`。
- **入参**：`{ uid: number, status: 'active' | 'disabled' }`。
- **安全边界**：
  - 禁止操作自己（`403`）；
  - 目标用户不存在返回 `404`；
  - 实时查库确认目标非 `admin` 角色（禁止禁用其他管理员，返回 `403`，须先在角色管理中降级）；
- **禁用动作（`status === 'disabled'`）**：
  1. 更新 `auth_user.status = 'disabled'`、`disabled_at = NOW()`；
  2. `deleteTokenByUid(targetUid)`（清空全端 Redis 会话）；
  3. `clearAllDeviceTokensByUid(targetUid)`（清空 `user_devices.token_hash`）；
  4. `invalidateUserAccessCache(targetUid)` + `invalidateApiTokenCacheByUid(targetUid)`；
  5. `disconnectNotificationStreams(targetUid)`（主动断开在线 SSE 流）；
  6. 记录审计日志 `{ operatorUid, targetUid, targetUname, status: 'disabled' }`。
- **启用动作（`status === 'active'`）**：
  1. 更新 `auth_user.status = 'active'`、`disabled_at = NULL`；
  2. `invalidateUserAccessCache(targetUid)` + `invalidateApiTokenCacheByUid(targetUid)`；
  3. 记录审计日志。

### 4. 管理员修改非管理员登录名：`POST /auth/admin/renameUser`
- **鉴权**：`allowCIDR` + `needSecret` + `needAuth: { clients: [MANAGE], roles: [ADMIN], permissions: [USER_MANAGE] }`。
- **入参**：`{ uid: number, newUname: string }`。
- **安全边界与校验**：
  - 禁止修改自己（`403`）、目标不存在（`404`）、实时查库禁止修改 `admin` 角色（`403`）；
  - 复用 `normalizeAndValidateUname` 校验 `newUname`（匹配 `^[a-zA-Z0-9][a-zA-Z0-9_]{1,49}$`，`2~50` 位、字母或数字开头、仅允许字母/数字/下划线）；
  - 按 `LOWER(uname) = LOWER(?) AND id != ?` 校验重名/大小写仿冒（存在冲突返回 `409`）；允许修正同一用户自身大小写（如 `alice` → `Alice`）；
  - 若 `newUname === user.uname`，直接幂等返回或提示未变更。
  - （同步将 `createAccountByAdmin` 切到同一 `normalizeAndValidateUname` 校验 + 不区分大小写判重，保持前后端与创建/改名规则完全一致。）
- **变更动作**：
  1. 更新 `auth_user.uname = newUname`、`update_time = NOW()`；若原 `nickname` 仍等于旧登录名 `user.uname`（或为空，即用户未自定义过昵称），则同步将 `nickname` 更新为 `newUname`（若用户已自定义过独立昵称，则保留其自定义昵称）；
  2. **强制全端客户端下线**：`deleteTokenByUid(targetUid)` + `clearAllDeviceTokensByUid(targetUid)` + `invalidateUserAccessCache(targetUid)` + `disconnectNotificationStreams(targetUid)`；
  3. **显式保留**：**不修改 `password`、不吊销 `user_api_tokens`（PAT 密钥持续有效）**；
  4. 记录审计日志 `{ operatorUid, targetUid, oldUname, newUname }`；
  5. 返回 `{ uid, oldUname, uname: newUname, nickname, displayName }`。

### 5. 管理员硬删除非管理员用户：`POST /auth/admin/deleteUser`
- **鉴权**：`allowCIDR` + `needSecret` + `needAuth: { clients: [MANAGE], roles: [ADMIN], permissions: [USER_MANAGE] }`。
- **入参**：`{ uid: number, confirmUname: string }`。
- **安全边界**：
  - 禁止删除自己（`403`）、目标不存在（`404`）、实时查库禁止删除 `admin` 角色（`403`）；
  - **强制前置状态**：要求目标用户当前必须已处于 `disabled` 状态（`status !== 'disabled'` 返回 `400`，防止误删活跃用户）；
  - **强制名称核对**：`confirmUname.trim() !== user.uname` 返回 `400`。
- **Fail-Safe 分库硬删除顺序（幂等可重试、零孤儿）**：
  1. **Step 1 — 凭证彻底断联**：`deleteTokenByUid(uid)` + `clearAllDeviceTokensByUid(uid)` + `disconnectNotificationStreams(uid)` + 失效缓存；
  2. **Step 2 — 幂等清理 3 个外部业务库**（任一步失败抛出异常时 `auth_user` 仍保留在禁用态，管理员可直接重试）：
     - `magic_book` 库（单库事务删除全部 9 张用户表）：`sync_devices`、`sync_profiles`、`sync_documents`、`sync_changelog`、`vault_meta`、`vault_entries`、`vault_audit`、`todo_tabs`、`todo_items`；
     - `media` 库：`DELETE FROM favorites WHERE user_id = ?`；
     - `socket` 库：`DELETE FROM channel_notification WHERE scope_type = 'user' AND scope_value = ?`；
     - **严禁触碰 `kuro` 库**（`kuro_community_account` / `kuro_game_sign` 的 `uid` 为库洛游戏社区 UID，非本站账号）。
  3. **Step 3 — `account` 库单事务硬删除**：
     - 依次删除 `user_roles`、`user_devices`、`user_api_tokens`、`user_rss_favorites`、`auth_user`；
  4. **Step 4 — 收尾缓存清理与审计**：
     - `invalidateUserAccessCache(uid)` + `invalidateApiTokenCacheByUid(uid)`；
     - 记录审计日志 `{ operatorUid, deletedUid: uid, deletedUname: user.uname, purged }`；
     - 返回 `{ deleted: true, uid, uname: user.uname, purged }`。

---

## 四、验收与校验 Checklist

- [x] **1.1** 更新 `resource/application-sqlite.yaml` 并新增 `account_auth_user_rebuild` 迁移脚本：`auth_user.id` 升级 `INTEGER PRIMARY KEY AUTOINCREMENT`，新增 `nickname`、`status`、`disabled_at` 及索引 `idx_auth_user_status`。
- [x] **1.2** 升级 `rbacService.js`、`authorizationFilter.js`、`apiTokenService.js` 与 `accountService.js`：
  - `resolveUserAccess(uid)` 实时回填 `exists` / `status` / `uname` / `nickname` / `displayName`；
  - 已硬删账号统一 `401`、已禁用账号统一 `403`（覆盖普通接口、登录、SSE、PAT）；
  - `bootstrapAccountRoles()` 仅在 `adminCount === 0` 时按 `auth.adminUsers` 授予管理员；
  - `resetPassword` 底层改按 `uid` 更新密码。
- [x] **1.3** 实现并注册 4 个接口及查询字段扩展（`authApi.js` / `accountService.js` / `accountRep.js`）：
  - `/auth/checkAuth`、`/auth/account/detail`、`/auth/admin/users` 返回 `nickname`、`displayName`（管理列表额外返回 `status`、`disabledAt`）；
  - `POST /auth/account/profile`（自助改昵称）；
  - `POST /auth/admin/setUserStatus`（禁用/启用非管理员）；
  - `POST /auth/admin/renameUser`（改非管理员登录名，强踢全端、保留密码与 PAT）；
  - `POST /auth/admin/deleteUser`（先外围 3 库再 `account` 库单事务硬删，严禁碰 `kuro` 库）。
- [x] **1.4** 新增完整单元测试（`test/accountLifecycleAndProfile.test.js`）：
  - 断言 `auth_user` 重表加 `AUTOINCREMENT` 后硬删除最大 `id` 用户再新建用户，新 `uid` 严格递增永不复用；
  - 断言用户自助改昵称后 `/auth/checkAuth` 立即返回新 `displayName`，且旧会话与 PAT 不中断；
  - 断言禁用用户后无法登录、旧会话被踢、SSE 断流、存量 PAT 返回无效；重新启用后可重新登录且原 PAT 自动恢复有效；
  - 断言 `createAccountByAdmin` 创建用户时默认写入 `nickname === uname`；迁移脚本回灌存量用户时同样将 `nickname` 置为 `uname`；
  - 断言 `createAccountByAdmin` 与 `renameUser` 共用 `^[a-zA-Z0-9][a-zA-Z0-9_]{1,49}$` 白名单校验（拒绝中文、下划线开头、连字符/点号/空白等非法字符）与不区分大小写判重；
  - 断言 `POST /auth/account/profile` 允许中文/空格昵称、传空串重置回当前 `uname`、拒绝控制字符与零宽/双向排版字符；
  - 断言管理员改登录名后旧会话全部下线、SSE 断流、用新登录名+原密码可登录、原 PAT 保持有效，且未自定义昵称时 `nickname` 随 `newUname` 同步更新、已自定义昵称时保持不变；重名/大小写冲突返回 `409`；
  - 断言硬删除仅允许已禁用非管理员且需 `confirmUname` 匹配，能清空 `account` + `magic_book`（9 表）+ `media.favorites` + `socket.channel_notification(user)`，且不影响 `kuro` 库；
  - 断言禁止对自己或其他 `admin` 执行禁用、改登录名、硬删除；
  - 断言 `bootstrapAccountRoles()` 在已有管理员时不会把释放后重名新建的账号提权为 `admin`。
- [x] **1.5** 运行 `node-server` 全量账号/权限/通知相关测试套件确认 100% 通过（9/9 PASS）。
