# `node-account` 统一用户账号中心后端配套设计方案 (`node-server`)

> 本文档为 `node-server` 支持新建统一账号自助前端 **`node-account`**（客户端标识 `client-account`）的完整后端契约、安全设计与实施清单。  
> 配套前端设计见 [`node-account/todo/Todo-AccountPortal.md`](../../node-account/todo/Todo-AccountPortal.md)；`node-manage` 边界收口规划见 [`node-manage/todo/Todo-AccountIntegration.md`](../../node-manage/todo/Todo-AccountIntegration.md)。

---

## 一、设计目标与边界划分

1. **理顺多端身份与权限职责**：
   - **`node-manage`（`client-manage`）**：保持纯管理员后台定位，仅允许具备 `manage:access` 的用户登录，承载运维控制与管理员级用户角色管理（`/auth/admin/*`）；
   - **`node-account`（`client-account`）**：面向**全部已注册用户**（`user`、`admin` 及未来任意组合角色），集中承载个人权限自省、密码安全、跨客户端登录会话上下线、Magic Book 设备管理与全领域 PAT 令牌签发。
2. **RBAC 兜底 PAT 签发安全**：
   - `client-account` 允许签发所有 `patIssuable: true` 的权限点（如 `todo:*`、`ops:*`、`arp:read/wake`）；
   - 真实签发边界完全由后端 RBAC 强制约束（`requestedScopes ⊆ user.effectivePermissions`）：普通用户在 `node-account` 只能看到并签发 `todo:*`，管理员在同一页面自动看到全量 `todo:*` + `ops:*` + `arp:*`。
3. **跨端登录会话安全脱敏（防会话劫持）**：
   - 列出用户全部客户端活跃会话时，**绝不向前端暴露原始 Bearer `tokenHash`**（防止单一页面被 XSS 后直接盗取其他高危客户端如 `client-manage` 的会话凭证）；
   - 服务端使用 `session_id = sha256("session:" + tokenHash).slice(0, 16)` 作为不透明会话标识下发，踢下线时仅在当前 `uid` 自己的活跃哈希集合内反查匹配后销毁。

---

## 二、客户端与权限注册表适配

### 1. 新增客户端标识 (`src/common/constants/authorizationConst.js`)
- 在 `NEED_AUTH_CLIENT` 中新增：
  ```js
  ACCOUNT: 'client-account'
  ```
- 同步在 `resource/application-dev.yaml`（及线上 K3s ConfigMap）的 `auth.allowedClients` 中补充配置（例如 `id: client-account`, `maxTokenStore: 5`）。
- 新增只读客户端展示元数据字典 `AUTH_CLIENT_META`（如 `client-manage -> 管理后台`、`client-account -> 账号中心`、`magic-book-pwa -> Magic Book PWA`、`client-anime -> 番剧站`、`client-media -> 媒体站` 等），供会话列表展示可读名称。

### 2. 更新 PAT 可签发客户端白名单 (`src/modules/account/constants/permissionConst.js`)
- 所有 `patIssuable: true` 的权限点，其 `patAllowedClients` 统一纳入 `NEED_AUTH_CLIENT.ACCOUNT`：
  - `todo:read` / `todo:write`：`[...MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.ACCOUNT]`
  - `ops:*`、`arp:read`、`arp:wake`：`[NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.ACCOUNT]`
- 所有 `patIssuable: false` 的高危权限（`manage:access`、`user:read`、`user:manage`、`arp:shutdown`、`anime:manage`、`media:inside`、`media:manage`）继续严格禁止通过 PAT 签发。

### 3. 路由放行 `client-account`
- **[`src/api/routes/account/apiTokenApi.js`](../src/api/routes/account/apiTokenApi.js)**：
  - `needAuth.clients` 新增 `NEED_AUTH_CLIENT.ACCOUNT`；
  - **通信秘钥兼容策略**：保持 `needSecret = () => 'mAou5820.magic-book'`（或扩展支持接受 `'mAou5820.authorization'` 与 `'mAou5820.magic-book'` 二选一，推荐在 `apiTokenApi.js` 保持原秘钥或由 `node-account` 按端点配置对应秘钥，确保 `node-todo` 零破坏兼容）。
- **[`src/api/routes/magicBook/deviceApi.js`](../src/api/routes/magicBook/deviceApi.js)**：
  - `/list` 与 `/remove` 的 `needAuth.clients` 新增 `NEED_AUTH_CLIENT.ACCOUNT`（`/register` 仍限定 `MAGIC_BOOK_ALL_CLIENTS`，避免账号中心误把自己注册为 Magic Book 同步设备）。

---

## 三、新增后端接口契约 (`/auth/*`)

全部新增接口挂在 [`src/api/routes/account/authApi.js`](../src/api/routes/account/authApi.js) 下（`needSecret: 'mAou5820.authorization'`，`needAuth: true` 允许任意已登录用户操作**自己**的数据）：

### 1. 个人权限与角色自省 (`POST /auth/myAccess`)
- **用途**：让任意普通用户或管理员在 `node-account` 查看自己当前拥有的角色说明、能力清单与有效权限（无需管理员 `user:read` 权限）。
- **响应**：
  ```json
  {
    "uid": 1,
    "uname": "maou",
    "client_id": "client-account",
    "roles": [
      {
        "role": "admin",
        "label": "系统管理员",
        "description": "拥有系统全部后台管理、运维调度、用户角色分配与全领域访问权限。",
        "capabilities": ["..."]
      }
    ],
    "permissions": [
      {
        "code": "todo:read",
        "group": "magicBook",
        "label": "Todo 只读",
        "description": "...",
        "patIssuable": true
      }
    ],
    "has_wildcard": true
  }
  ```

### 2. 登录元数据增强 (`authorizationStore.js` & `accountService.js`)
- `userLogin(uname, password, clientId, { loginIp, userAgent })`：在 JWT 载荷中增量写入 `loginIp`（真实 IP）与 `userAgent`（截断至 ≤ 160 字符），存量老 JWT 无此字段时安全返回 `null`，**零破坏兼容**。

### 3. 跨客户端活跃会话管理接口

| 方法 | 路径 | 请求体 | 行为与响应 |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/sessions/list` | `{}` | 汇总当前 `uid` 在全部 `NEED_AUTH_CLIENT` 下的有效会话列表（优先读 Redis `user_tokens:{uid}:{clientId}` + `token:{hash}`，Redis 离线时回退本地内存索引），返回 `{ total, sessions: [{ session_id, client_id, client_label, is_current, issued_at, expires_at, last_active_at, login_ip, user_agent }] }`（按 `is_current DESC, last_active_at DESC` 排序，绝不返回原始 `tokenHash`） |
| `POST` | `/auth/sessions/revoke` | `{ session_id: string }` | 在当前 `uid` 自己的活跃会话中按 `session_id` 精确匹配对应 `hash` 并调用 `deleteToken(hash)`；找不到返回 `404`（防止跨用户越权踢人） |
| `POST` | `/auth/sessions/revokeClient` | `{ client_id: string, keep_current?: boolean }` | 下线当前 `uid` 在指定 `client_id` 下的活跃会话（若 `client_id` 是当前客户端且 `keep_current: true`，保留当前请求会话） |
| `POST` | `/auth/sessions/revokeOthers` | `{}` | 一键踢出当前 `uid` 除当前会话外的全部其他端活跃会话，返回 `{ revoked_count }` |

### 4. Redis 仓储能力补充 (`authorizationStore.js`)
在 `AuthorizationStore` 基类与 `RedisAuthorizationStore` 子类新增以下方法：
- `listTokensByUid(uid)`：
  - 按 `Object.values(NEED_AUTH_CLIENT)` 遍历 `user_tokens:${uid}:${clientId}`（避免 `KEYS *` 阻塞 Redis），读取每个活跃 `hash` 对应的 `score`（`lastActiveAt`）与 `token:${hash}`，过滤已过期 JWT（并顺手清理僵尸 `hash`），返回内部结构 `{ hash, clientId, iat, exp, lastActiveAt, loginIp, userAgent }[]`；
  - Redis 离线时自动回退读取本地内存 `#store` + `#hashStore`。
- `revokeSessionById(uid, sessionId)`、`revokeOtherSessions(uid, currentHash)`：由 `authorizationService.js` 封装导出，统一使用 `sha256('session:' + hash).slice(0, 16)` 映射，保证外部接口绝不接触原始 `hash`。

---

## 四、代码变更全景 (`node-server`)

```text
node-server/
├── resource/
│   └── application-dev.yaml                            # [修改] auth.allowedClients 增加 client-account
├── src/
│   ├── common/constants/
│   │   └── authorizationConst.js                       # [修改] 新增 NEED_AUTH_CLIENT.ACCOUNT 与 AUTH_CLIENT_META
│   ├── modules/
│   │   ├── account/
│   │   │   ├── constants/permissionConst.js            # [修改] patIssuable 权限点的 patAllowedClients 纳入 ACCOUNT
│   │   │   └── service/accountService.js               # [修改] userLogin 记录 loginIp/userAgent；新增 getMyAccess
│   │   └── authorization/
│   │       ├── authorizationStore.js                   # [修改] 新增 listTokensByUid（支持 Redis 与内存回退）
│   │       └── authorizationService.js                 # [修改] 新增 listUserSessions / revokeUserSession / revokeClientSessions / revokeOtherUserSessions
│   └── api/routes/
│       ├── account/
│       │   ├── authApi.js                              # [修改] /login 透传 ip/ua；新增 /myAccess 与 /sessions/{list,revoke,revokeClient,revokeOthers}
│       │   └── apiTokenApi.js                          # [修改] needAuth.clients 纳入 NEED_AUTH_CLIENT.ACCOUNT
│       └── magicBook/
│           └── deviceApi.js                            # [修改] /list 与 /remove 放行 NEED_AUTH_CLIENT.ACCOUNT
└── test/
    └── accountPortalApi.test.js                        # [新增] 隔离单测（client-account PAT 签发、myAccess、跨端会话列出/脱敏/防越权踢出/revokeOthers）
```

> **零数据库 DDL 变更**：所有会话数据复用现有 Redis / 内存 `AuthorizationStore`，权限与 PAT 复用现有 `user_roles` 与 `user_api_tokens`。

---

## 五、分阶段实施计划与验证 Checklist (`node-server`)

### Phase 1: 客户端注册与权限放行
- [x] **1.1** 在 `authorizationConst.js` 新增 `NEED_AUTH_CLIENT.ACCOUNT = 'client-account'` 与 `AUTH_CLIENT_META`，更新 `resource/application-dev.yaml`。
- [x] **1.2** 在 `permissionConst.js` 将 `NEED_AUTH_CLIENT.ACCOUNT` 加入所有 `patIssuable: true` 权限点的 `patAllowedClients`。
- [x] **1.3** 更新 `apiTokenApi.js` 与 `magicBook/deviceApi.js`（仅 `/list`、`/remove`）放行 `NEED_AUTH_CLIENT.ACCOUNT`。

### Phase 2: 个人权限自省与跨端会话上下线
- [x] **2.1** 在 `accountService.js` 实现 `getMyAccess(uid, clientId)`，并在 `userLogin` 增量写入 `loginIp`、`userAgent`。
- [x] **2.2** 在 `authorizationStore.js` 实现 `listTokensByUid(uid)`（Redis + 内存回退，同步补充 `redisDB.zRangeWithScores`），在 `authorizationService.js` 封装基于脱敏 `session_id` 的会话查询与踢下线方法。
- [x] **2.3** 在 `authApi.js` 挂载 `/auth/myAccess` 与 `/auth/sessions/{list,revoke,revokeClient,revokeOthers}`。

### Phase 3: 语法校验与隔离自动化测试
- [x] **3.1** 对全部新增与修改文件执行 `node --check` 语法校验。
- [x] **3.2** 编写并运行隔离单测 `test/accountPortalApi.test.js`：
  - [x] 验证普通用户通过 `client-account` 仅可见/可签发 `todo:*`，管理员通过 `client-account` 可签发 `todo:*` + `ops:*` + `arp:read/wake`，且双方均不可签发 `patIssuable: false` 权限；
  - [x] 验证 `/auth/myAccess` 返回结构化角色能力描述与有效权限；
  - [x] 验证 `/auth/sessions/list` 不泄露原始 `tokenHash`、准确标记 `is_current`；
  - [x] 验证 `/auth/sessions/revoke` 防跨用户越权踢出，`/auth/sessions/revokeOthers` 保留当前会话并清除其他端会话。
- [x] **3.3** 全量回归既有单测 `test/accountRbacAuth.test.js`、`test/opsMcp.test.js`、`test/magicBookTodoMcp.test.js`、`test/notificationObservability.test.js`、`test/mcpFramework.test.js`、`test/magicBookDeviceSession.test.js`、`test/magicBookTodoVscode.test.js`。
- [x] **3.4** 线上 K3s ConfigMap 补充 `client-account` 配置并与 `node-account` 完成端到端联调（已验证通过）。
