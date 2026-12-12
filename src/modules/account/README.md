# Account 模块：角色与权限（RBAC）开发指引

本目录承载 `node-server` 的统一账号、多角色 RBAC（Role-Based Access Control）与个人访问令牌（PAT）核心实现。本文档面向维护或扩展角色、权限点、客户端门禁与 PAT Scope 的开发者。

> 如需了解 HTTP 路由与 SSE/WS 频道上的 `needAuth` 声明写法，请配合阅读 [`src/api/routes/README.md`](../../api/routes/README.md)。

---

## 一、核心设计理念

1. **Code-First 多角色 RBAC**：
   - 所有**权限点定义**（[`permissionConst.js`](./constants/permissionConst.js)）与**角色套餐定义**（[`roleConst.js`](./constants/roleConst.js)）均在代码中集中声明，享受 Git 版本管理、启动期 Fail-Fast 校验与零 DDL 变更成本；
   - 数据库（`account.db -> user_roles`）仅持久化「用户 `uid` ↔ 角色 `role`」的多对多映射，支持单用户绑定多个角色并自动合并权限。
2. **单一事实来源（Single Source of Truth）**：
   - HTTP 路由鉴权（`AuthEngine`）、实时通道准入（SSE / WebSocket）、PAT 签发与校验、MCP Tool 权限过滤，以及管理后台动态渲染（`POST /auth/admin/rbacMeta`、`POST /auth/myAccess`）均直接读取同一份权限与角色注册表，避免多端硬编码漂移。
3. **实时计算与最小权限**：
   - Token 与一次性 Ticket **绝不缓存旧权限**；请求到达时统一通过 `resolveUserAccess(uid)` 实时加载账号启用态、角色与展开权限；
   - PAT / MCP 运行期强制执行 **`token.scopes ∩ user.effectivePermissions`** 交集计算，用户被降权或禁用后存量令牌秒级失权。

### 核心文件导航

| 文件 | 职责 |
| :--- | :--- |
| [`constants/permissionConst.js`](./constants/permissionConst.js) | 全站权限点枚举 `PERMISSION`、元数据注册表 `PERMISSION_DEFINITIONS`、特权客户端基线约束 `CLIENT_REQUIRED_PERMISSIONS` |
| [`constants/roleConst.js`](./constants/roleConst.js) | 角色枚举 `USER_ROLE`、角色元数据套餐 `USER_ROLE_DEFINITIONS`、默认角色 `DEFAULT_USER_ROLES` |
| [`constants/apiTokenConst.js`](./constants/apiTokenConst.js) | PAT 令牌前缀 `mbt_`、配额常量，以及从 `PERMISSION_DEFINITIONS` 投影生成的 `API_TOKEN_SCOPE_DEFINITIONS` |
| [`utils/rbacUtil.js`](./utils/rbacUtil.js) | 角色归一化、`implies` 依赖递归展开、权限/角色匹配（`hasAllPermissions` / `hasAnyRole`）、PAT 交集计算 |
| [`utils/authPolicyUtil.js`](./utils/authPolicyUtil.js) | 路由与频道声明式策略构造器（`authPublic` / `authOptional` / `authService` / `authAuthenticated` / `authPermission` / `authManage` / `authAnyOf`） |
| [`service/rbacService.js`](./service/rbacService.js) | `resolveUserAccess(uid)`（30s 短缓存）与 `invalidateUserAccessCache(uid)` |
| [`service/accountService.js`](./service/accountService.js) | 启动角色自检 `bootstrapAccountRoles`、角色元数据导出 `getRbacMeta`、角色调整与降权踢线 `updateUserRoles`、权限自省 `getMyAccess` |
| [`service/apiTokenService.js`](./service/apiTokenService.js) | PAT 签发（`patIssuable` 与用户自身权限边界校验）、可用 Scope 列表与运行期交集鉴权 |
| [`repository/userRoleRep.js`](./repository/userRoleRep.js) | `account.db -> user_roles` 查询与事务替换 |

---

## 二、权限体系（`permissionConst.js`）

### 1. 命名规范与通配符约束
- 权限码统一采用小写冒号分段格式：`<domain>:<action>` 或 `<domain>:<subDomain>:<action>`（如 `todo:read`、`ops:schedule:write`、`media:inside`）。
- 特殊通配符 `PERMISSION.ALL`（`'*'`）**仅允许用于超级管理员角色定义内部**；路由策略构造器（`authPolicyUtil.js`）与 `AuthEngine.compileRouteAuth()` 在启动期严禁任何路由或 PAT 直接声明 `'*'`。

### 2. 权限点元数据字段说明

每条记录注册在 `PERMISSION_DEFINITIONS` 中：

```js
Object.freeze({
    code: PERMISSION.OPS_SCHEDULE_WRITE,       // 唯一权限码
    group: 'ops',                              // 分组标识（供前端分组渲染）
    label: '定时任务控制',                      // 人类可读名称
    description: '手动触发、暂停、恢复或重载定时任务', // 能力说明
    implies: Object.freeze([PERMISSION.OPS_SCHEDULE_READ]), // 前置蕴含权限
    patIssuable: true                          // 是否允许作为 PAT Scope 签发给外部 Agent
})
```

- **`implies`（权限蕴含链）**：`rbacUtil.expandImpliedPermissions()` 会自动递归展开并防环去重。例如拥有 `user:manage` 会自动展开为 `['manage:access', 'user:read', 'user:manage']`，因此路由与角色定义只需声明最高语义权限即可，不必手工重复罗列底层只读权限。
- **`patIssuable`（安全红线）**：
  - `true`：允许受控委托给外部 Agent / MCP 的读写能力（自动投影进入 `API_TOKEN_SCOPE_DEFINITIONS`）；
  - `false`：仅允许用户交互式登录态执行的高危或后台特权操作（如 `manage:access`、`user:manage`、`ops:system:write`、`arp:shutdown`、`media:inside` 等），**严禁通过 PAT 委托**。

### 3. 特权客户端基线门禁（`CLIENT_REQUIRED_PERMISSIONS`）

```js
export const CLIENT_REQUIRED_PERMISSIONS = Object.freeze({
    [NEED_AUTH_CLIENT.MANAGE]: Object.freeze([PERMISSION.MANAGE_ACCESS])
});
```

在 `CLIENT_REQUIRED_PERMISSIONS` 中注册的客户端会自动触发全链路四重保护（无需在各处硬编码判断客户端名称）：
1. **登录拦截**：`userLogin()` 校验目标用户是否具备对应基线权限，缺失则直接拒绝 `403`；
2. **运行期兜底**：`AuthEngine` 对任何来自该客户端的 `required` 路由请求自动叠加校验基线权限；
3. **启动期审计**：`AuthEngine.compileRouteAuth()` 自动派生特权客户端集合，凡面向该客户端的路由/频道若未声明细粒度 `permissions` 或 `conditionalPermissions`，在 `strict` 模式下直接阻断启动；
4. **降权精准踢线**：`updateUserRoles()` 对比改前/改后有效权限，一旦失去某客户端的基线权限，立即注销该用户在该客户端下的全部会话并切断关联 SSE / WebSocket 连接。

> 未出现在 `CLIENT_REQUIRED_PERMISSIONS` 中的普通面向用户客户端（如 `client-account`、`client-media`、`client-anime`、`magic-book-*`）默认允许任意启用态用户登录。

### 4. 现行权限点全景速查

| 分组 (`group`) | 枚举常量 | 权限码 | 蕴含 (`implies`) | 可签发 PAT |
| :--- | :--- | :--- | :--- | :---: |
| `magicBook` | `TODO_READ` | `todo:read` | - | 是 |
| `magicBook` | `TODO_WRITE` | `todo:write` | `todo:read` | 是 |
| `manage` | `MANAGE_ACCESS` | `manage:access` | - | 否 |
| `manage` | `USER_READ` | `user:read` | `manage:access` | 否 |
| `manage` | `USER_MANAGE` | `user:manage` | `user:read` | 否 |
| `ops` | `OPS_SCHEDULE_READ` | `ops:schedule:read` | - | 是 |
| `ops` | `OPS_SCHEDULE_WRITE` | `ops:schedule:write` | `ops:schedule:read` | 是 |
| `ops` | `OPS_NOTIFICATION_SYSTEM` | `ops:notification:system` | - | 否 |
| `ops` | `OPS_NOTIFICATION_READ` | `ops:notification:read` | `ops:notification:system`, `ops:notification:media`, `ops:notification:anime` | 是 |
| `ops` | `OPS_STORAGE_READ` | `ops:storage:read` | - | 是 |
| `ops` | `OPS_STORAGE_WRITE` | `ops:storage:write` | `ops:storage:read` | 是 |
| `ops` | `OPS_SYSTEM_READ` | `ops:system:read` | `manage:access` | 否 |
| `ops` | `OPS_SYSTEM_WRITE` | `ops:system:write` | `ops:system:read` | 否 |
| `arp` | `ARP_READ` | `arp:read` | - | 是 |
| `arp` | `ARP_WAKE` | `arp:wake` | `arp:read` | 是 |
| `arp` | `ARP_SHUTDOWN` | `arp:shutdown` | `arp:read` | 否 |
| `anime` | `OPS_NOTIFICATION_ANIME` | `ops:notification:anime` | - | 否 |
| `anime` | `ANIME_MANAGE` | `anime:manage` | `manage:access`, `ops:notification:anime` | 否 |
| `media` | `OPS_NOTIFICATION_MEDIA` | `ops:notification:media` | - | 否 |
| `media` | `MEDIA_INSIDE` | `media:inside` | - | 否 |
| `media` | `MEDIA_INGEST` | `media:ingest` | - | 是 |
| `media` | `MEDIA_MANAGE` | `media:manage` | `manage:access`, `ops:notification:media`, `media:ingest` | 否 |

---

## 三、角色体系（`roleConst.js`）

### 1. 多角色叠加与默认兜底
- 角色本质上是**带说明文档的权限集合**，由 `USER_ROLE_DEFINITIONS` 声明并通过 `POST /auth/admin/rbacMeta` 下发给 `node-manage` 动态渲染，前端无需硬编码角色列表。
- 单用户可同时绑定多个角色；`resolvePermissionsFromRoles(roles)` 对所有角色的 `permissions` 取并集并展开 `implies`。
- 若某有效用户在 `user_roles` 表中无任何合法记录（例如历史存量账号或旧角色已下线），运行期自动安全回落至 `DEFAULT_USER_ROLES`（`['user']`）。

### 2. 角色元数据字段说明

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `role` | `string` | 持久化写入 `user_roles.role` 的唯一小写标识（须同步注册在 `USER_ROLE` 枚举中） |
| `label` | `string` | 前端展示名称（如「系统管理员」） |
| `description` | `string` | 角色职责简述 |
| `capabilities` | `string[]` | 面向用户/管理员展示的自然语言能力清单（用于 `node-manage` 与 `POST /auth/myAccess`） |
| `permissions` | `string[]` | 该角色授予的权限码列表（无需手动展开 `implies`，运行期会自动递归展开） |
| `assignable` | `boolean` | 是否允许在后台为用户分配该角色 |
| `isDefault` | `boolean` | 是否为新用户默认角色标记 |
| `order` | `number` | 展示与归一化排序权重（升序） |

### 3. 预置角色

| 角色 | 展示名 | 权限集合 | 说明 |
| :--- | :--- | :--- | :--- |
| `admin` | 系统管理员 | `['*']`（展开为 `['*', ...ALL_PERMISSION_CODES]`） | 拥有全部后台管理、用户角色管理、高危运维与全领域权限 |
| `user` | 普通用户 | `['todo:read', 'todo:write']` | 默认注册角色，具备按个人 `uid` 隔离的日常功能与个人 Todo PAT 签发能力 |
| `media_inside` | 私密媒体成员 | `['media:inside']` | 拥有媒体库内部私密主题及对应分类资源的访问权限，可与 `user` / `media_manager` 叠加分配 |
| `anime_manager` | 番剧管理员 | `['anime:manage']`（自动蕴含 `manage:access`、`ops:notification:anime`） | 登录 `node-manage` 管理番剧条目、RSS 订阅规则与字体，自动接收番剧领域通知 |
| `media_manager` | 媒体库管理员 | `['media:manage']`（自动蕴含 `manage:access`、`ops:notification:media`） | 登录 `node-manage` 管理媒体库普通内容与 Bilive 录播（不含 `media:inside`），自动接收媒体/录播通知 |
| `ops_viewer` | 运维只读 | `['manage:access', 'ops:schedule:read', 'ops:notification:read', 'ops:storage:read', 'ops:system:read', 'arp:read']` | 只读查看定时任务、SSH 日志流、全站告警通知、存储快照与主机状态，可签发只读运维 PAT |
| `notification_subscriber` | 运维通知订阅者 | `['ops:notification:read']`（自动展开 `system / media / anime` 三域通知） | 订阅接收全站系统维护与领域实时告警通知，**不含 `manage:access`（无法登录管理后台）**，适合叠加至日常账号 |

### 4. 领域通知受众路由约定（`notificationConst.js`）
- 通知系统按 [`NOTIFICATION_EVENT_DEFAULT_SCOPE`](../notification/constants/notificationConst.js) 自动为未显式指定受众的 `pushNotification()` 分配领域权限码（业务调用方无需逐处手写 `scopeValue`）：
  - **系统/运维/个人任务**（`schedule-job`、`system-config`、`clash-subscribe`、`kuro-game-sign`、`message`）→ `ops:notification:system`；
  - **媒体与录播域**（`media-minio`、`media-crawl`、`bilive-stream`）→ `ops:notification:media`；
  - **番剧与 RSS 域**（`anime-rss-task`、`bangumi-image`、`anime-rss-subscribe` 汇总）→ `ops:notification:anime`（用户个人追番收藏更新仍走 `scopeType: 'user'`）；
- 角色无需关心具体事件名：`media_manager` / `anime_manager` 借 `implies` 自动收到本领域通知；`notification_subscriber` / `ops_viewer` 借 `ops:notification:read` 自动聚合全站三域通知并兼容历史旧记录；新增事件时只需在 `NOTIFICATION_EVENT_DEFAULT_SCOPE` 登记归属域即可。

---

## 四、运行期解析、启动自检与降权联动

### 1. 实时解析与短缓存（`rbacService.js`）
- `resolveUserAccess(uid)` 返回 `{ uid, exists, status, isActive, uname, nickname, displayName, avatarUrl, roles, permissions, hasWildcard, isAdmin }`，进程内短缓存 **30 秒**。
- 凡修改用户角色、启用/禁用状态、昵称/用户名、头像或硬删除用户，**必须立即调用 `invalidateUserAccessCache(uid)`** 保证秒级生效。

### 2. 启动期角色引导与孤儿检测（`bootstrapAccountRoles`）
服务启动时自动执行：
1. **首次冷启动管理员兜底**：仅当数据库 `user_roles` 中 `admin` 角色数量为 `0` 时，才依据配置 `auth.adminUsers` 为匹配用户授予 `admin`（一旦系统已有管理员便不再按用户名自动提权，防止旧管理员改名/硬删释放用户名后重启误提权）。
2. **未知角色巡检**：扫描 `user_roles` 中不在 `VALID_USER_ROLES` 白名单里的残留记录，**只打日志并推送 `SYSTEM_CONFIG` 告警通知、不自动删库**；运行期自动过滤非法角色并安全回落。

### 3. 角色变更安全保护（`updateUserRoles`）
管理员通过 `POST /auth/admin/updateUserRoles` 修改用户角色时，内部依次执行：
1. 校验入参均为 `assignable === true` 的合法角色；
2. **单事务防锁死保护**：禁止移除系统最后一名 `admin` 的管理员角色；
3. 事务替换 `user_roles` 记录；
4. 立即失效 `userAccessCache` 与该用户的 `apiTokenService` 校验缓存；
5. 遍历 `CLIENT_REQUIRED_PERMISSIONS`，对所有**失权客户端**调用 `revokeUnifiedClientSessions(uid, clientId, { keepCurrent: false })`，同步销毁会话并切断对应 SSE / WebSocket 实时连接。

---

## 五、PAT 令牌与 MCP 交集模型

1. **同源投影**：`apiTokenConst.js` 从 `PERMISSION_DEFINITIONS` 筛选 `patIssuable === true` 自动生成 `API_TOKEN_SCOPE_DEFINITIONS` 与 `ALLOWED_API_TOKEN_SCOPES`。
2. **签发入口与权限边界**（[`apiTokenApi.js`](../../api/routes/account/apiTokenApi.js) & `apiTokenService.js`）：
   - 全站 PAT 签发接口 `/account/api-token/*` 统一收口于 `node-account`（路由层强制 `authAuthenticated([NEED_AUTH_CLIENT.ACCOUNT])`）；
   - 请求签发（或默认兜底）的每一个 Scope 及其 `implies` 展开结果，必须同时满足：**在 `patIssuable === true` 白名单内** 且 **当前登录用户自身具备该权限**；
   - `listAvailableScopes({ permissions })` 自动过滤出当前用户允许勾选的 Scope 列表。
3. **运行期交集生效（MCP 与 HTTP `authPat` 通用）**：
   - `verifyApiToken()` 校验令牌未过期、未吊销且所属账号处于 `active` 状态后，实时调用 `resolveUserAccess(uid)` 并计算：
     `effectiveScopes = intersectScopesWithPermissions(token.scopes, access.permissions)`；
   - HTTP 路由通过 `authPat(permissions)` 显式启用 PAT 接入（仅允许 `patIssuable === true` 权限点，携带 `Authorization: Bearer mbt_...` 时自动豁免前端静态 `secret`），因此即使用户此前签发了长期 PAT，一旦被降权或禁用，该令牌在 MCP 与 HTTP 接口调用时均会立即失权（`403` / `401`）。

---

## 六、开发者实操指南（How-To）

### 场景 A：新增一个细粒度权限点
1. 在 [`constants/permissionConst.js`](./constants/permissionConst.js) 的 `PERMISSION` 枚举中新增常量（如 `MEDIA_EXPORT: 'media:export'`）。
2. 在 `PERMISSION_DEFINITIONS` 中补充对应的元数据条目，明确填写：
   - `group`、`label`、`description`；
   - `implies`（如有前置只读/后台准入依赖，例如 `[PERMISSION.MANAGE_ACCESS]`）；
   - `patIssuable`（谨慎评估是否允许外部 Agent 持有，高危操作一律 `false`）。
3. 若 `patIssuable: true` 且代码需要通过 `API_TOKEN_SCOPES` 引用，同步在 [`constants/apiTokenConst.js`](./constants/apiTokenConst.js) 的 `API_TOKEN_SCOPES` 中补一行映射（`API_TOKEN_SCOPE_DEFINITIONS` 与白名单会自动同步，无需手动维护）。
4. 若需要将该权限授予除 `admin`（通配符 `*` 已自动包含全部新权限）以外的特定角色，更新 [`constants/roleConst.js`](./constants/roleConst.js)。
5. 在目标路由或实时频道中引用新权限（如 `authManage(PERMISSION.MEDIA_EXPORT)`），并运行全站审计单测验证。

### 场景 B：新增一个业务角色（如 `media_admin` 或 `ops_viewer`）
1. 在 [`constants/roleConst.js`](./constants/roleConst.js) 的 `USER_ROLE` 中新增枚举值（小写下划线或连字符，如 `MEDIA_ADMIN: 'media_admin'`）。
2. 在 `USER_ROLE_DEFINITIONS` 中新增角色套餐定义：
   ```js
   Object.freeze({
       role: USER_ROLE.MEDIA_ADMIN,
       label: '媒体库管理员',
       description: '负责管理媒体库视频、播单、标签与私密资源，不包含系统运维与用户管理权限。',
       capabilities: Object.freeze([
           '登录 node-manage 并管理媒体库内容与存储配置',
           '访问媒体库私密分类资源'
       ]),
       permissions: Object.freeze([
           PERMISSION.MEDIA_MANAGE, // 会自动 implies 展开 manage:access
           PERMISSION.MEDIA_INSIDE
       ]),
       assignable: true,
       isDefault: false,
       order: 3
   })
   ```
3. **无需修改数据库表结构，也无需修改 `node-manage` 前端代码**：`POST /auth/admin/rbacMeta` 与 `POST /auth/myAccess` 会自动透出新角色及其权限与能力说明。

### 场景 C：新增一个受基线权限保护的特权客户端
1. 在 [`src/common/constants/authorizationConst.js`](../../common/constants/authorizationConst.js) 注册新客户端常量与元数据；
2. 在 [`constants/permissionConst.js`](./constants/permissionConst.js) 新增对应准入权限点（通常 `patIssuable: false`），并写入 `CLIENT_REQUIRED_PERMISSIONS`；
3. 此后登录门禁、`AuthEngine` 运行期基线校验、`AuthEngine` 启动期细粒度权限审计与角色降权踢线将**全部自动生效**。

### 场景 D：安全下线一个旧角色
1. 先在管理后台将持有该角色的用户调整为新角色（或先将旧角色的 `assignable` 设为 `false` 停止新分配）；
2. 确认 `user_roles` 中无残留后再从 `roleConst.js` 删除；若仍有历史残留，启动时 `bootstrapAccountRoles()` 会发出 `SYSTEM_CONFIG` 告警且运行期自动安全忽略，不会导致服务报错。

### 场景 E：在路由与业务层消费权限
- **路由/频道层（BFLA）**：使用 [`utils/authPolicyUtil.js`](./utils/authPolicyUtil.js) 声明 `needAuth`（如 `authManage(PERMISSION.ANIME_MANAGE)`、`authPermission(...)`、`authAuthenticated(...)`），详见 [`src/api/routes/README.md`](../../api/routes/README.md)。
- **业务/对象层（BOLA）**：直接读取由 `AuthEngine` 注入的不可变主体 `req.actor`：
  - `req.actor.can(PERMISSION.MEDIA_INSIDE)` / `req.actor.assertCan(PERMISSION.MEDIA_INSIDE)`
  - `req.actor.hasRole(USER_ROLE.ADMIN)`
  - `req.actor.uid`（用于个人数据归属隔离）

---

## 七、校验与测试命令

修改角色、权限或 PAT 定义后，建议运行以下隔离单测（均使用临时 SQLite，不污染生产库）：

```bash
# RBAC 角色展开、4 层鉴权、PAT 交集与实时降权踢线
node --test test/accountRbacAuth.test.js

# AuthEngine 管线、anyOf / conditionalPermissions 与 BOLA 保护
node --test test/authEnginePipeline.test.js

# 全站 HTTP + SSE + WS 路由权限严格审计（Default Deny / 权限码合法性 / 特权端细粒度校验）
node --test test/routeAuthAudit.test.js

# AccountPortal PAT Scope 签发边界、/auth/myAccess 与跨端会话管理
node --test test/accountPortalApi.test.js
```
