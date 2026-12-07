# Code-First 多角色 RBAC 与统一权限体系设计 (`node-server`)

> 本文档为 `node-server` 引入**代码驱动的多角色 RBAC（Code-First RBAC）**权限体系的完整架构设计、数据库升迁方案与实施清单。  
> 核心思路：**以细粒度权限点（Permission）作为全站唯一约束原子，角色（Role）作为代码预置的权限集合，用户可绑定一个或多个角色，并将用户权限点与 PAT Scope 同源统一**，从而一步打通 HTTP 后台接口、PAT 签发边界、聚合 MCP 网关与未来 `node-manage` 用户管理页面。  
> 关联文档：[`todo/Todo-McpPlatform.md`](./Todo-McpPlatform.md)、[`todo/Todo-NotificationObservability.md`](./Todo-NotificationObservability.md)。

---

## 一、背景与架构定位

### 1. 现状缺口
核对 [`authApi.js`](../src/api/routes/account/authApi.js) 与 [`accountService.js`](../src/modules/account/service/accountService.js) 后，当前系统存在以下底层限制：
1. **无用户级权限模型**：只有客户端校验（`clientId`）和网络白名单（`allowLanCIDR`），任意注册用户在内网拿到 `node-manage` 即可登录 `client-manage`。
2. **单一角色字段易遇交叉瓶颈**：若仅设 `admin` / `user` 单字段，未来一旦需要为亲友/协作者组合授予部分能力（如「看内部媒体 + 唤醒主机」但不能动「定时任务 / 用户管理」），会引发角色组合爆炸。
3. **权限体系割裂风险**：若路由按 `role` 校验、PAT 按 `scope` 校验、MCP 再另配 `requiredRoles`，会产生多份重复配置且容易漂移。

### 2. 目标架构模板：**Code-First RBAC + 轻量 ABAC + Scope 交集**
- **不做重型 5 表动态 RBAC**：权限点与预置角色套餐作为**代码注册表**维护（带中文名称、描述、能力清单），版本可控、IDE 有类型提示、无冗余表和动态角色编辑器负担；
- **库表极简落盘**：仅新增一张幂等关联表 `user_roles(uid, role)`（不修改 `auth_user` 原表），支持用户多角色组合，存量用户零回填默认拥有 `['user']`；
- **权限点与 PAT Scope 同源**：统一使用 `<domain>:<action>` 词表，路由、MCP、PAT 全部只认权限点；PAT 实际生效权限自动取 **`token.scopes ∩ user.effectivePermissions`**，实现“权限回收即全链路生效”；
- **与现有 ABAC 自然叠加**：继续保留 `uid` 数据归属隔离（资源属性）、`allowLanCIDR`（网络属性）与 `clientId`（客户端属性），构成完整纵深防御。

---

## 二、统一权限点与角色套餐注册表

### 1. 权限点注册表 (`src/modules/account/constants/permissionConst.js`)

作为全站**唯一权限词表**（HTTP 路由、PAT Scope、MCP Tool 共享）：

```js
import { MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';

/**
 * 全站统一细粒度权限点枚举 (`<domain>:<action>` 或 `<domain>:<subDomain>:<action>`)
 * @readonly
 */
export const PERMISSION = Object.freeze({
    ALL: '*',                                   // 超级通配（仅限 admin 角色持有）

    // 个人数据：Magic Book Todo
    TODO_READ: 'todo:read',
    TODO_WRITE: 'todo:write',

    // 管理后台准入与用户角色管理
    MANAGE_ACCESS: 'manage:access',             // 登录 client-manage 后台的基准准入权限
    USER_READ: 'user:read',                     // 查看用户列表与 RBAC 角色/权限元数据
    USER_MANAGE: 'user:manage',                 // 调整用户角色（严禁通过 PAT 委托）

    // 运维监控（供后台接口及后续 ops MCP 使用）
    OPS_SCHEDULE_READ: 'ops:schedule:read',
    OPS_SCHEDULE_WRITE: 'ops:schedule:write',
    OPS_NOTIFICATION_READ: 'ops:notification:read',
    OPS_STORAGE_READ: 'ops:storage:read',
    OPS_STORAGE_WRITE: 'ops:storage:write',

    // 局域网设备管理
    ARP_READ: 'arp:read',
    ARP_WAKE: 'arp:wake',
    ARP_SHUTDOWN: 'arp:shutdown',               // 高危操作（严禁通过 PAT 委托）

    // 内容域管理（按需逐步细化接入）
    ANIME_MANAGE: 'anime:manage',
    MEDIA_INSIDE: 'media:inside',
    MEDIA_MANAGE: 'media:manage'
});
```

每个权限点在 `PERMISSION_DEFINITIONS` 中声明完整元数据：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `code` | `string` | 权限标识（与 PAT Scope 字符串完全一致） |
| `group` | `string` | 所属领域分组（`magicBook` / `manage` / `ops` / `arp` / `anime` / `media`） |
| `label` | `string` | 中文展示名称（供 `node-manage` 与 `node-todo` 前端渲染） |
| `description` | `string` | 权限能力说明 |
| `implies` | `string[]` | 隐含前置权限链（如 `todo:write -> ['todo:read']`、`user:manage -> ['user:read', 'manage:access']`） |
| `patIssuable` | `boolean` | **是否允许签发为 PAT Scope**：高危管理权限（如 `user:manage`、`arp:shutdown`、`manage:access`）设为 `false`，从根源禁止 AI Agent 提权或关机 |
| `patAllowedClients` | `string[]` | 当 `patIssuable: true` 时，允许签发该 Scope 的客户端白名单（如 `todo:*` 允许 `MAGIC_BOOK_ALL_CLIENTS + MANAGE`；运维类仅 `MANAGE`） |

> **向后兼容 `apiTokenConst.js`**：[`src/modules/account/constants/apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js) 直接从 `PERMISSION_DEFINITIONS.filter(d => d.patIssuable)` 投影导出 `API_TOKEN_SCOPES`、`API_TOKEN_SCOPE_DEFINITIONS`、`ALLOWED_API_TOKEN_SCOPES`，既有引用代码与单测零破坏。

### 2. 预置角色套餐注册表 (`src/modules/account/constants/roleConst.js`)

角色是**具名的权限集合**，附带完整展示元数据供 `node-manage` 用户管理页动态渲染：

```js
export const USER_ROLE = Object.freeze({
    ADMIN: 'admin',
    USER: 'user'
    // 未来按需零迁移扩展组合角色，例如：
    // MEDIA_TRUSTED: 'media_trusted',       // permissions: [PERMISSION.MEDIA_INSIDE]
    // ANIME_MAINTAINER: 'anime_maintainer', // permissions: [PERMISSION.MANAGE_ACCESS, PERMISSION.ANIME_MANAGE]
    // HOMELAB_GUEST: 'homelab_guest',       // permissions: [PERMISSION.ARP_READ, PERMISSION.ARP_WAKE]
});

export const USER_ROLE_DEFINITIONS = Object.freeze([
    Object.freeze({
        role: USER_ROLE.ADMIN,
        label: '系统管理员',
        description: '拥有系统全部后台管理、运维调度、用户角色分配与全领域访问权限。',
        capabilities: Object.freeze([
            '登录 node-manage 管理后台并操作全部运维、内容与存储管理接口',
            '查看用户列表并为用户分配或调整角色',
            '签发与使用运维类 PAT 令牌及对应 MCP 服务'
        ]),
        permissions: Object.freeze([PERMISSION.ALL]),
        assignable: true,
        isDefault: false,
        order: 1
    }),
    Object.freeze({
        role: USER_ROLE.USER,
        label: '普通用户',
        description: '默认注册角色，可使用按个人账号隔离的日常功能。',
        capabilities: Object.freeze([
            '读写个人 Magic Book Todo、同步配置与密码金库数据',
            '使用个人番剧/媒体收藏与播放进度记录',
            '签发与使用个人 Todo 类 PAT 令牌及 MCP 服务'
        ]),
        permissions: Object.freeze([
            PERMISSION.TODO_READ,
            PERMISSION.TODO_WRITE
        ]),
        assignable: true,
        isDefault: true,
        order: 2
    })
]);
```

### 3. 权限展开与判定工具 (`src/modules/account/utils/rbacUtil.js`)
提供无副作用纯函数，供登录、过滤器、PAT 与 MCP 共用：
- `normalizeRoles(rawRoles)`：去重、过滤非法角色名，若结果为空则安全兜底为 `[USER_ROLE.USER]`；
- `resolvePermissionsFromRoles(roles)`：汇总所有角色的 `permissions` 并递归展开 `implies` 依赖链（若包含 `'*'` 则标记拥有全量权限，同时展开全部已定义权限列表便于前端展示与 PAT 交集计算）；
- `hasAllPermissions(userPermissions, requiredPermissions)`：支持 `'*'` 通配与单字符串/数组 AND 校验；
- `intersectScopesWithPermissions(tokenScopes, userPermissions)`：计算 PAT/MCP 的实时有效权限集合（`token.scopes ∩ user.effectivePermissions`）。

---

## 三、数据库设计（零改动原表，100% 幂等迁移）

### 1. 新增关联表 `user_roles`（归属 `account.db`）
同步维护至 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml) 的 `account` 库，并在 `resource/execution/<YYYYMMDD_HHMMSS>/account_user_roles.sort_1.sql` 提供幂等迁移脚本（不修改 SQLite `journal_mode`）：

```sql
-- ==============================================================================
-- 迁移说明: 用户多角色关联表 (account.db -> user_roles)
-- 采用独立关联表而非修改 auth_user：
-- 1. CREATE TABLE IF NOT EXISTS 100% 幂等，无 ALTER TABLE 风险
-- 2. 存量用户在 user_roles 中无记录时默认拥有 ['user'] 基准角色，无需数据回填
-- 3. 索引 idx_user_roles_role 支持高效统计 admin 人数（防最后一个管理员被误删）
-- ==============================================================================

CREATE TABLE IF NOT EXISTS user_roles (
  `uid` INTEGER NOT NULL,
  `role` VARCHAR(32) NOT NULL,
  `create_time` DATETIME NOT NULL,
  PRIMARY KEY (`uid`, `role`)
);
CREATE INDEX IF NOT EXISTS `idx_user_roles_role` ON user_roles(`role`, `uid`);
```

### 2. 管理员零锁死初始化 (`bootstrapAccountRoles`)
在 `resource/application-main.yaml`（或 K3s ConfigMap）支持配置：
```yaml
auth:
  adminUsers:
    - <your-admin-uname>   # 启动时确保列表中已存在用户被授予 'admin' 角色（幂等 INSERT OR IGNORE，只增不删）
```
在 [`src/application.js`](../src/application.js) 的 `await doMigrations()` 之后、`await startServer()` 之前执行 `await bootstrapAccountRoles()`：
1. 读取 `__env.get('auth.adminUsers', [])`，对已存在的用户名幂等写入 `(uid, 'admin')` 并打印明确日志；
2. 统计 `COUNT(1) FROM user_roles WHERE role = 'admin'`：若为 `0`，输出醒目 `__log.warn` 提示配置 `auth.adminUsers`，避免运维不知情锁死。

---

## 四、四层鉴权链路统一联动

### 公共访问上下文缓存 (`accountService.js`)
- `resolveUserAccess(uid)`：返回 `{ uid, roles, permissions, isAdmin }`，进程内短缓存 `30s`（按 `uid` 索引）；未命中时查 `user_roles` 主键前缀索引（无记录自动回落 `['user']`），通过 `resolvePermissionsFromRoles(roles)` 计算有效权限。
- `invalidateUserAccessCache(uid)`：角色变更或单测清理时即时失效缓存。

### 防线一：客户端登录门禁 ([`authorizationConst.js`](../src/common/constants/authorizationConst.js) & [`accountService.js`](../src/modules/account/service/accountService.js))
1. 在 `authorizationConst.js` 定义客户端基线准入权限：
   ```js
   export const CLIENT_REQUIRED_PERMISSIONS = Object.freeze({
       [NEED_AUTH_CLIENT.MANAGE]: Object.freeze([PERMISSION.MANAGE_ACCESS])
   });
   ```
2. `userLogin(uname, password, clientId)`：
   - 查询用户并计算 `access = await resolveUserAccess(userInfo.id)`；
   - 若 `CLIENT_REQUIRED_PERMISSIONS[clientId]` 非空且 `!hasAllPermissions(access.permissions, required)` → 抛出 `403`（普通用户直接无法登录 `node-manage`）；
   - 通过后签发 Token 载荷 `{ id, uname, roles: access.roles, clientId }`。
3. `POST /auth/checkAuth`：返回 `{ uid, uname, roles, permissions }`（增量向后兼容，供前端控制菜单/按钮显示）。

### 防线二：HTTP 路由过滤器 ([`authorizationFilter.js`](../src/api/filters/authorizationFilter.js))
在 [`types/routeTypes.d.ts`](../types/routeTypes.d.ts) 扩展 `ApiNeedAuthConfig`：
```ts
export interface ApiNeedAuthConfig {
  clients?: Array<string>;
  /** 所需细粒度权限点（字符串或数组，AND 语义）；同时自动叠加 CLIENT_REQUIRED_PERMISSIONS 基线约束 */
  permissions?: string | Array<string>;
  /** 可选角色白名单语法糖（满足任一角色即可） */
  roles?: Array<string>;
  when?: (ctx: ApiAuthRequestContext) => boolean;
  verify?: (ctx: ApiAuthVerifyContext) => boolean | Promise<boolean>;
}
```
过滤器执行流程：
1. 解出 `userInfo` 后调用 `resolveUserAccess(userInfo.id)`，实时回填 `userInfo.roles` 与 `userInfo.permissions`（**无缝兼容升级前无 `roles` 字段的存量 Redis JWT，且用户降权后不依赖旧 JWT**）；
2. 依次校验：
   - `CLIENT_REQUIRED_PERMISSIONS[userInfo.clientId]`（**零改动自动保护现网全部 23+ `MANAGE` 后台路由**）；
   - `needAuth.permissions`（细粒度权限点校验，供后续路由按权限细分）；
   - `needAuth.roles`（可选语法糖）；
3. 任一不满足返回 HTTP **`403`**（与未登录/Token 过期 `401` 明确区分）。

### 防线三：PAT 签发边界 ([`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) & [`apiTokenApi.js`](../src/api/routes/account/apiTokenApi.js))
- 签发铁律（消除独立的 `allowedRoles` 冗余配置）：
  $$\text{允许签发的 Scopes} = \{ s \in \text{PERMISSION\_DEFINITIONS} \mid s.\text{patIssuable} \land \text{clientId} \in s.\text{patAllowedClients} \land s \in \text{user.effectivePermissions} \}$$
- `createApiToken(uid, payload, { clientId, permissions })`：
  - 若调用方未传 `permissions`，自动通过 `resolveUserAccess(uid)` 获取；
  - 校验请求的每个 scope（以及展开 `implies` 后的依赖 scope）均满足上述铁律，任一越权返回 `403`。
- `listAvailableScopes({ clientId, permissions })`（`POST /account/api-token/scopes`）：按同一公式过滤返回，确保前端仅展示当前用户 + 当前客户端真正有权签发的 Scope。

### 防线四：PAT / MCP 运行期交集裁切 ([`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) & `src/core/mcp/`)
1. **`verifyApiToken(rawToken, clientIp)`**：
   - 获取令牌记录的同时通过 `resolveUserAccess(record.uid)` 拿到用户当前实时 `{ roles, permissions }`；
   - **实时权限交集**：`effectiveScopes = intersectScopesWithPermissions(record.scopes, access.permissions)`；
   - 返回对象包含 `{ id, uid, name, tokenPrefix, roles: access.roles, scopes: effectiveScopes }`（原始 `record.scopes` 仅代表令牌申请上限，实际权限永不超过用户当前所拥有的权限！）。
   - 提供 `invalidateApiTokenCacheByUid(uid)`，角色变更时即时清缓存。
2. **MCP 平台 (`src/core/mcp/`)**：
   - `McpAuthContext` 与 `McpToolContext` 透传 `roles: string[]`（以及已裁切后的 `scopes: string[]`）；
   - `defineMcpModule` 新增可选模块级门禁 `requiredPermissions?: string | string[]`：
     - 独立端点 `/mcp/<endpoint>`：在 `mcpAuth` 中校验 `authCtx.scopes` 是否满足 `requiredPermissions`，不满足返回 HTTP `403`；
     - 聚合网关 `/mcp`：在 `isModuleEligibleForGateway` 中校验，不满足直接跳过整个模块；同时每个 Tool 的 `scopes` 继续复用同一套 `effectiveScopes` 自动过滤隐藏！
   - **效果示例**：用户 A 拥有 `admin` 角色，签发了一个带 `['todo:read', 'ops:notification:read']` 的 PAT；后来管理员移除其 `admin` 角色 → 瞬间（缓存失效后）该 PAT 的 `effectiveScopes` 自动缩减为 `['todo:read']`，不仅 `/mcp/ops` 直接 403，连聚合网关 `/mcp` 里的 `ops_*` 工具也会自动消失，且不影响其继续正常读写自己的 Todo。

---

## 五、面向 `node-manage` 的用户与角色管理接口 (`/auth/admin/*`)

在 [`src/api/routes/account/authApi.js`](../src/api/routes/account/authApi.js) 新增 3 个管理接口（均受 `allowLanCIDR` + `clients: [MANAGE]` + 对应权限点保护）：

| 方法 | 路径 | 所需权限 | 请求参数 | 响应与安全保障 |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/auth/admin/rbacMeta` | `user:read` | `{}` | 返回 `{ roles: USER_ROLE_DEFINITIONS, permissions: PERMISSION_DEFINITIONS }`，供 `node-manage` 动态渲染全部角色描述、能力清单与权限分组，**前端零硬编码** |
| `POST` | `/auth/admin/listUsers` | `user:read` | `{}` | 返回 `{ users: [{ id, uname, roles, create_time, update_time }] }`（脱敏，绝不含 `password`） |
| `POST` | `/auth/admin/updateUserRoles` | `user:manage` | `{ uid: number, roles: string[] }` | 校验 `uid` 存在、目标 `roles` 非空且均在 `assignable` 白名单内；**若移除 `admin` 角色，校验系统中至少还保留 1 名其他 `admin`（防最后一个管理员锁死）**；单事务更新 `user_roles` 后立即联动：`invalidateUserAccessCache(uid)` + `invalidateApiTokenCacheByUid(uid)` + 若失去 `manage:access` 则吊销该用户活跃登录态（`deleteTokenByUid(uid)`） |

---

## 六、前后端联动约定与跨仓库渐进演进策略

为避免权限底座升级一次性耦合多个前端仓库（`node-media` / `node-manage` / `node-anime` / `node-todo`），采用**两阶段解耦演进**：

### 1. 本期范围（阶段 A：仅 `node-server`，前端零破坏）
- 上线完整的 Code-First 多角色 RBAC 底座（`user_roles`、四层防线、`/auth/checkAuth` 增量返回、`/auth/admin/*`）；
- **统一状态码语义约定**（供所有兄弟前端仓库后续遵循）：
  - **`401 Unauthorized`**：未登录、Token 过期或非法、客户端不匹配 → 前端清理本地登录态并引导重新登录；
  - **`403 Forbidden`**：已登录但当前用户权限点/角色不足 → 前端**不得清空登录态**，应提示无权限或自动降级回普通视图；
- **`/auth/checkAuth` 权限契约**：响应由 `{ uid, uname }` 增量扩展为 `{ uid, uname, roles, permissions }`（前端统一封装 `hasPermission(code)`：`permissions.includes('*') || permissions.includes(code)`，无需硬编码角色名判断）；
- **本期暂不收紧 `mediaCheckSupporter.js` 与 `anime` NSFW 的现有判定逻辑**，保证既有 `node-media` / `node-manage` / `node-anime` 前端零改动平滑运行。

### 2. 后续跨仓库联调（阶段 B：按独立文档分项推进）
按 `AGENTS.md` 规范，跨仓库改造在各自仓库 `todo/` 单独建档并互相引用：
- **`media:inside` 入口与响应内容隔离**（`node-server` + `node-media` + `node-manage`）：
  - 后端：[`mediaCheckSupporter.js`](../src/modules/media/supporter/mediaCheckSupporter.js) 的 `needAuthWhenInside` 增加 `permissions: [PERMISSION.MEDIA_INSIDE]`、`ensureVideoAccess` 增加 `media:inside` 校验，并对混合收藏/播放历史做 `categories.type === 1` 响应级裁剪；
  - 前端：`node-media` / `node-manage` 按 `hasPermission('media:inside')` 控制私密主题切换入口，并在权限撤销或收到 `403` 时自动退回普通主题 `inside=0`。
- **`node-manage` 管理页面演进**：新增「用户与角色管理页」（对接 `/auth/admin/rbacMeta`、`/listUsers`、`/updateUserRoles`）与「API Token 管理页」（对接 `/account/api-token/*`），按 `permissions` 控制菜单与危险操作显隐。
- **`anime:nsfw`（可选）**：按同样模式由前端入口 + 后端 `searchAnime` / `searchBySemantic` 响应过滤协同控制。

---

## 七、代码变更全景

```text
node-server/
├── resource/
│   ├── application-sqlite.yaml                               # [修改] account 库新增 user_roles 表 DDL 与索引
│   ├── application-main.yaml                                 # [修改] 补充 auth.adminUsers 配置说明
│   └── execution/<YYYYMMDD_HHMMSS>/
│       └── account_user_roles.sort_1.sql                     # [新增] 幂等建表 user_roles 与索引脚本
├── types/
│   ├── authorizationTypes.d.ts                               # [修改] UserInfo 增加 roles / permissions
│   ├── routeTypes.d.ts                                       # [修改] ApiNeedAuthConfig 增加 permissions / roles
│   └── mcpTypes.d.ts                                         # [修改] McpAuthContext / McpToolContext 增加 roles；McpModuleConfig 增加 requiredPermissions
├── src/
│   ├── application.js                                        # [修改] doMigrations() 后调用 bootstrapAccountRoles()
│   ├── common/constants/
│   │   └── authorizationConst.js                             # [修改] 新增 CLIENT_REQUIRED_PERMISSIONS (MANAGE -> ['manage:access'])
│   ├── api/
│   │   ├── filters/authorizationFilter.js                    # [修改] 实时 resolveUserAccess + 校验 CLIENT_REQUIRED_PERMISSIONS / permissions / roles (403)
│   │   └── routes/account/
│   │       ├── authApi.js                                    # [修改] /checkAuth 返回 roles/permissions；新增 /admin/{rbacMeta,listUsers,updateUserRoles}
│   │       └── apiTokenApi.js                                # [修改] 透传 permissions 给 createApiToken 与 listAvailableScopes
│   ├── core/mcp/
│   │   ├── mcpAuth.js                                        # [修改] 透传 roles 并校验 requiredPermissions (403)
│   │   ├── mcpServerFactory.js                               # [修改] McpToolContext 暴露只读 roles
│   │   └── mcpRegistry.js                                    # [修改] 独立端点透传 requiredPermissions + 聚合网关按 requiredPermissions 过滤模块
│   └── modules/account/
│       ├── constants/
│       │   ├── permissionConst.js                            # [新增] PERMISSION 枚举与 PERMISSION_DEFINITIONS 权限注册表
│       │   ├── roleConst.js                                  # [新增] USER_ROLE 枚举与 USER_ROLE_DEFINITIONS 角色套餐元数据
│       │   └── apiTokenConst.js                              # [修改] 从 permissionConst 投影 patIssuable 权限，保持全部旧导出 100% 兼容
│       ├── utils/
│       │   └── rbacUtil.js                                   # [新增] normalizeRoles / resolvePermissionsFromRoles / hasAllPermissions / intersectScopesWithPermissions
│       ├── repository/
│       │   ├── accountRep.js                                 # [修改] 新增 selectById / selectIdsByUnames / selectAllSafe
│       │   └── userRoleRep.js                                # [新增] user_roles 仓储（selectRolesByUid / replaceRolesInTx / grantRoleIfAbsent / countByRole / selectAllUserRoles）
│       └── service/
│           ├── accountService.js                             # [修改] resolveUserAccess(30s 缓存)、bootstrapAccountRoles、登录权限校验、getRbacMeta / listUsersWithRoles / updateUserRoles
│           └── apiTokenService.js                            # [修改] 签发校验 user.permissions ∩ patAllowedClients、verifyApiToken 实时交集裁切、invalidateApiTokenCacheByUid
└── test/
    └── accountRbacAuth.test.js                               # [新增] 隔离临时库单测（建表、EXPLAIN QUERY PLAN、多角色并集、老 JWT 兼容、403、PAT 交集裁切、MCP 角色权限回收、防删最后 admin）
```

---

## 八、分阶段实施计划与验证 Checklist

### Phase 1: 权限/角色注册表与 `user_roles` 数据底座
- [x] **1.1** 新建 `src/modules/account/constants/permissionConst.js`（`PERMISSION`、`PERMISSION_DEFINITIONS`、`PERMISSION_MAP`、`CLIENT_REQUIRED_PERMISSIONS`）与 `roleConst.js`（`USER_ROLE`、`USER_ROLE_DEFINITIONS`、`USER_ROLE_MAP`），重构 `apiTokenConst.js` 投影复用并保持向后兼容。
- [x] **1.2** 新建 `src/modules/account/utils/rbacUtil.js`（角色归一化、权限并集 + `implies` 展开、通配判定、PAT 交集裁切）。
- [x] **1.3** 更新 `resource/application-sqlite.yaml` 的 `account` 库新增 `user_roles` DDL，并在 `resource/execution/20261207_145500/` 创建幂等升迁 SQL `account_user_roles.sort_1.sql`。
- [x] **1.4** 新建 `src/modules/account/repository/userRoleRep.js` 与 `src/modules/account/service/rbacService.js`（解耦循环依赖），扩展 `accountRep.js`，更新 `types/{authorizationTypes,routeTypes,mcpTypes}.d.ts`。

### Phase 2: 四层鉴权联动与管理接口
- [x] **2.1** 在 `permissionConst.js` 新增 `CLIENT_REQUIRED_PERMISSIONS`（`MANAGE -> ['manage:access']`，零循环依赖）。
- [x] **2.2** 升级 `accountService.js`：实现 `resolveUserAccess`（30s 缓存，位于 `rbacService.js`）、`invalidateUserAccessCache`、`bootstrapAccountRoles`、登录基线权限校验，以及 `getRbacMeta` / `listUsersWithRoles` / `updateUserRoles`（含最后一名 `admin` 防误删 + 缓存/登录态联动回收），并在 `application.js` 接入启动同步。
- [x] **2.3** 升级 `authorizationFilter.js`：实时回填 `userInfo.roles` / `userInfo.permissions` 并强制执行 `CLIENT_REQUIRED_PERMISSIONS`、`needAuth.permissions`、`needAuth.roles`（不足返回 403）。
- [x] **2.4** 升级 `apiTokenService.js` 与 `apiTokenApi.js`：签发/列表按 `patIssuable + patAllowedClients + userPermissions` 三重约束；`verifyApiToken` 实时取 `token.scopes ∩ user.effectivePermissions` 并暴露 `invalidateApiTokenCacheByUid`。
- [x] **2.5** 升级 `src/core/mcp/{mcpAuth,mcpServerFactory,mcpRegistry}.js`：支持 `roles` 透传与模块级 `requiredPermissions` 校验（独立端点 403、聚合网关自动隐藏）。
- [x] **2.6** 更新 `authApi.js`：`/checkAuth` 返回 `roles`/`permissions`，新增 `/auth/admin/{rbacMeta,listUsers,updateUserRoles}`。

### Phase 3: 语法校验与隔离自动化测试
- [x] **3.1** 对所有新增与修改文件执行 `node --check` 语法校验。
- [x] **3.2** 编写并运行隔离临时库单测 `test/accountRbacAuth.test.js`：
  - [x] 对 `user_roles` 关键查询（按 `uid` 查角色、按 `role` 统计人数）执行 `EXPLAIN QUERY PLAN` 确认命中主键/索引；
  - [x] 验证存量用户无 `user_roles` 记录时默认拥有 `['user']` 及对应权限；
  - [x] 验证 `bootstrapAccountRoles` 按 `auth.adminUsers` 幂等授予 `admin`；
  - [x] 验证普通用户登录 `client-manage` 被 403 拦截，管理员正常登录；
  - [x] 验证老 JWT（不含 `roles` 载荷）经过 `authorizationFilter` 实时加载权限：管理员放行、普通用户 403；
  - [x] 验证多角色权限并集、`implies` 展开、`patIssuable: false` 禁止签发 PAT、普通用户无法签发管理员 Scope；
  - [x] 验证 PAT/MCP 运行期实时交集裁切：管理员签发运维 PAT 后被移除 `admin` 角色，其 PAT 立即失去运维权限且在聚合网关 `/mcp` 中自动隐藏运维工具，但个人 Todo 权限不受影响；
  - [x] 验证 `/auth/admin/rbacMeta` 返回完整角色描述与能力清单，`/auth/admin/updateUserRoles` 拒绝移除最后一名 `admin`。
- [x] **3.3** 全量回归既有单测 `test/mcpFramework.test.js`、`test/magicBookTodoMcp.test.js`、`test/magicBookDeviceSession.test.js`、`test/magicBookTodoVscode.test.js`。
- [x] **3.4** 部署并配置 `auth.adminUsers` 后，验证 `node-manage` 登录与 `/mcp` 端到端联调（已确认 `node-manage` 登录、后台接口与 `/mcp` 聚合网关 `todo_list_tabs` 均正常）。
