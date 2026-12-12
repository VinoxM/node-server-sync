# HTTP 路由原生 PAT 认证与媒体入库最小权限治理方案 (`Todo-HttpPatAuth`)

> 关联文档：[`Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md)（§10.1 演进项）  
> 权限与角色指引：[`src/modules/account/README.md`](../src/modules/account/README.md)  
> 路由鉴权指引：[`src/api/routes/README.md`](../src/api/routes/README.md)

---

## 一、背景与设计目标

### 1.1 当前痛点
1. **媒体入库与规则脚本链路策略割裂**：
   - [`videoManageApi.js`](../src/api/routes/media/manage/videoManageApi.js) 的 `/preCheck`、`/create` 与 [`mediaDisplayApi.js`](../src/api/routes/media/mediaDisplayApi.js) 的 `/videos/checkPolicy` 当前采用 `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))`，依赖 `allowCIDR + 前端共享静态 secret` 放行脚本；
   - [`policyManageApi.js`](../src/api/routes/media/manage/policyManageApi.js) 的 `/addRule`、`/removeRule` 当前仅允许 `authManage(MEDIA_MANAGE)`，外部脚本直接调用会返回 `401`。
2. **静态密钥模式的局限**：
   - 所有外部脚本共享前端硬编码密钥 `mAou5820.media.manage`，无法按脚本独立签发与单点吊销、无过期时间、无调用者归因与最后访问 IP/时间审计；
   - 依赖 `allowCIDR` 做外层信任假设，无法平滑扩展到未来**公网自动化脚本 / 第三方集成 API** 的限权调用场景。
3. **已有成熟 PAT 底座未复用到 HTTP 路由**：
   - 项目已完成多用户 PAT 体系（[`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) 的 `mbt_*` 令牌签发、SHA-256 哈希存储、有效期、单点吊销、`last_used_time / ip` 审计以及 `token.scopes ∩ user.effectivePermissions` 实时交集计算），但目前仅接入 MCP，HTTP 路由的 `AuthEngine` 尚未原生识别。

### 1.2 核心目标
1. **将 PAT（`Authorization: Bearer mbt_...`）一等公民化接入 `AuthEngine`**：
   - 扩展 `ApiActor` 主体模型支持 `'pat'`；
   - 提供正交策略构造器 **`authPat(permissions, extra)`**（`mode: 'pat'`），既可单独用于纯脚本/公网 API，也可通过 `authAnyOf(authManage(...), authPat(...))` 与后台页面无缝共存；
   - 启动期 Fail-Fast 强校验：`mode: 'pat'` 必配非空具体权限码，且所有权限码必须在 `PERMISSION_DEFINITIONS` 中显式声明 `patIssuable: true`（彻底杜绝将 `user:manage`、`media:manage`、`media:inside` 等高危权限误开放给 PAT）。
2. **拆分媒体入库最小权限 `media:ingest`**：
   - 不把包含删视频/改选项/管录播的 `media:manage` 暴露给 PAT，而是拆出最小化的 `PERMISSION.MEDIA_INGEST = 'media:ingest'`（`patIssuable: true`），并由 `media:manage` 通过 `implies` 自动蕴含；
   - 覆盖全部 5 条媒体入库与规则脚本接口（`/media/manage/videos/preCheck`、`/create`、`/media/manage/policy/addRule`、`/removeRule`、`/media/display/videos/checkPolicy`）。
3. **面向未来公网脚本调用的通用限权底座**：
   - 内网接口继续保留 `allowCIDR`；未来开放公网 PAT 接口时，只需不配 `allowCIDR`（可叠加 `tokenBucket` 限流与 `ipBlocker`），外部脚本仅凭标准 `Authorization: Bearer mbt_...` 请求头即可安全调用，无需携带前端私有 `secret` / `client-id` / `client-secret` / `device-id`。

---

## 二、权限与主体模型设计

### 2.1 新增最小化入库权限 `media:ingest`（[`permissionConst.js`](../src/modules/account/constants/permissionConst.js)）

| 字段 | 值 | 说明 |
| :--- | :--- | :--- |
| 枚举名 | `PERMISSION.MEDIA_INGEST` | `'media:ingest'` |
| `group` | `'media'` | 归属媒体域 |
| `label` | `'媒体入库与过滤规则'` | 前端 `node-account` PAT 勾选页展示名 |
| `description` | `'允许自动化脚本校验并创建视频入库任务，以及维护黑白名单过滤规则（不含删除与高危配置）'` | 最小权限说明 |
| `implies` | `[]` | **不含 `manage:access`**，避免签发或持有该权限可登录管理后台 |
| `patIssuable` | **`true`** | 允许在 `node-account` 签发为 PAT Scope |

同步调整：
- `PERMISSION.MEDIA_MANAGE` 的 `implies` 扩展为：`[PERMISSION.MANAGE_ACCESS, PERMISSION.OPS_NOTIFICATION_MEDIA, PERMISSION.MEDIA_INGEST]`；
  - `admin`（`*`）与 `media_manager`（`media:manage`）均天然拥有 `media:ingest`，可在 `node-account` 为外部脚本签发仅含 `media:ingest` 的最小权限 PAT；
  - 普通 `user`、`anime_manager`、`ops_viewer`、`media_inside` 均不具备该权限，无法签发也无法调用。
- [`apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js) 在 `API_TOKEN_SCOPES` 中补齐 `MEDIA_INGEST: PERMISSION.MEDIA_INGEST`（`API_TOKEN_SCOPE_DEFINITIONS` 与 `ALLOWED_API_TOKEN_SCOPES` 自动同源投影）。

### 2.2 扩展 `ApiActor` 主体模型（[`types/routeTypes.d.ts`](../types/routeTypes.d.ts) & [`authEngine.js`](../src/api/core/authEngine.js)）

```ts
export type ApiActorType = 'anonymous' | 'user' | 'pat' | 'service';

export interface ApiActor {
  readonly type: ApiActorType;
  readonly isAuthenticated: boolean;
  readonly isUser: boolean;
  readonly isPat: boolean;       // 新增
  readonly isService: boolean;
  readonly uid: number | null;   // user 与 pat 均填充所属用户 uid（用于归因与数据隔离）
  readonly uname: string | null; // user 与 pat 均填充所属用户名
  readonly clientId: string | null;   // pat 为 null
  readonly deviceId: string | null;   // pat 为 null
  readonly tokenId: string | null;    // 新增：仅 pat 态非空
  readonly tokenName: string | null;  // 新增：仅 pat 态非空
  readonly tokenPrefix: string | null;// 新增：仅 pat 态非空（用于安全日志归因）
  readonly serviceName: string | null;
  readonly roles: ReadonlyArray<string>;       // pat 为空数组（不继承交互式角色语义）
  readonly permissions: ReadonlyArray<string>; // pat 为实时交集 token.scopes ∩ user.effectivePermissions
  // 方法语义：
  // - can / assertCan: user 与 pat 均按 permissions 校验
  // - hasRole: 仅 user 生效，pat 恒返回 false（防止 PAT 绕过 roles: ['admin'] 交互式限制）
  // - assertAuthenticated: user 或 pat 通过，anonymous / service 抛 401
  // - assertClient: 仅 user 且命中 clients 白名单通过，pat 抛 401（防止 PAT 误入交互客户端专属 BOLA）
}
```

> 同步在 [`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) 的 `verifyApiToken()` 返回值补充 `uname: access.uname`，无需额外查库。

---

## 三、`AuthEngine` 与守卫协同设计

### 3.1 新增正交策略模式 `mode: 'pat'` 与构造器 `authPat()`

在 [`authPolicyUtil.js`](../src/modules/account/utils/authPolicyUtil.js) 新增 `authPat(permissions, extra)`：

```js
/**
 * 显式声明允许个人访问令牌（PAT，Authorization: Bearer mbt_...）调用的受控策略
 * - 强制要求非空具体权限码，且全部权限码必须具备 patIssuable: true（加载期与编译期双重 fail-fast）
 * - 支持与 authManage / authAuthenticated 等通过 authAnyOf 组合实现人机双通道
 * @param {string | ReadonlyArray<string>} permissions
 * @param {Partial<import('#types/routeTypes.d.ts').ApiNeedAuthConfig>} [extra]
 */
export function authPat(permissions, extra = undefined) {
    const normalizedPerms = assertValidPatPermissions(permissions, 'authPat');
    return Object.freeze({
        ...(extra || {}),
        mode: 'pat',
        permissions: normalizedPerms
    });
}
```

### 3.2 启动期 Fail-Fast 审计不变量（[`authEngine.js`](../src/api/core/authEngine.js)）

在 `compileSinglePolicy` 与 `auditCompiledRoutePolicy` 新增 `mode === 'pat'` 强约束：
1. `mode: 'pat'` 必须声明非空 `permissions`（禁止无权限裸 PAT 路由）；
2. 所有声明的 `permissions` 与 `conditionalPermissions` 必须存在于 `PERMISSION_MAP` 且 **`PERMISSION_MAP[code].patIssuable === true`**（任何将 `user:manage`、`media:manage`、`media:inside`、`ops:system:write`、`arp:shutdown` 写入 `authPat` 的错误配置在启动期即直接阻断）；
3. `mode: 'pat'` 禁止声明 `roles`（PAT 是 Scope 委派模型，不承载交互式角色）。

### 3.3 请求期执行管线与 `needSecretGuard` 协作（关键安全边界）

回顾当前守卫顺序（[`guards/index.js`](../src/api/core/guards/index.js)）：
`apiDisabled (-1000)` → `allowHosts / allowCIDR (-900)` → `ipDisabled (-800)` → `tokenBucket (-700)` → `needSecret (-600)` → `rbacAuth (-500)`

#### 1. `needSecretGuard` 对 PAT 请求的标准化豁免
- **问题**：外部脚本（含未来的公网客户端 / `curl` / Python 脚本）使用标准 `Authorization: Bearer mbt_...` 调用接口时，不应强迫它们在请求头里再硬编码前端私有 `secret`（如 `mAou5820.media.manage`）。
- **方案**：在 `needSecretGuard` 的启动期 `compile({ config })` 阶段预判当前路由的 `needAuth` 是否包含 `mode: 'pat'` 分支（通过辅助函数 `policyAllowsPat(config.needAuth)`）：
  - **不含 `pat` 分支的路由**（全站 95%+ 常规路由）：行为 100% 不变，绝不因携带 `Bearer mbt_` 跳过 `secret` 校验；
  - **显式包含 `pat` 分支的路由**：仅当请求头 `Authorization` 以 `Bearer mbt_`（`API_TOKEN_PREFIX`）开头时跳过 `needSecretGuard`，立即交由紧随其后的 `rbacAuth (-500)` 进行密码学 PAT 核验；
  - **防伪造 `Bearer mbt_fake` 回落绕过**：在 `AuthEngine.authenticateAndAuthorize()` 的 `anyOf` 求值中，一旦检测到请求携带 `Bearer mbt_...` 前缀且 `pat` 分支鉴权失败（无效/吊销/过期 `401` 或 Scope 不足 `403`），立即标记 `hadPatRejection = true`，**严禁回落至后续 `service` 分支**，且优先返回准确状态码（无效令牌 `401`，Scope 不足 `403`）。

#### 2. `AuthEngine.#evaluateSingle` 对 `mode: 'pat'` 的求值流程
1. 从 `req.headers.authorization` 提取 Bearer Token；
2. 若不是 `mbt_` 前缀（如浏览器传的是普通 JWT 或未传头）→ 抛 `401`（在 `anyOf` 中让其他分支如 `authManage` 正常接管）；
3. 调用 `apiTokenService.verifyApiToken(rawToken, authReqCtx.realIp)`：
   - 令牌不存在、已吊销、已过期，或绑定用户已禁用/硬删 → 抛 `401`（并记 `evalState.patAttempted = true`）；
4. 构造 `actor = createActor({ type: 'pat', patInfo })`（此时 `actor.permissions` 已经是 `token.scopes ∩ user.effectivePermissions`）；
5. 校验 `compiled.permissions`（AND 语义，缺失抛 `403: Forbidden: insufficient token scopes.`）；
6. 若存在 `conditionalPermissions` / `verify`，按统一 `verifyCtx` 执行二次校验；
7. 挂载 `req.actor = actor`（**不挂载或保持 `req.userInfo` 仅在需要兼容时审慎处理**——本批媒体接口回调均不依赖 `req.userInfo`，推荐保持 `req.actor` 为唯一权威主体，避免业务误将 PAT 当作带 `clientId/deviceId` 的交互会话）。

### 3.4 面向未来公网调用的限流与防护衔接
当前这套设计天然支持未来向公网开放部分 PAT 接口：
- **内网专用接口**（如本次的 `/media/manage/*`）：路由继续保留 `allowCIDR`（`-900` 层拦截公网流量）；
- **未来公网受控接口**：路由去掉 `allowCIDR`，采用 `needAuth: authPat(PERMISSION.XXX)`（或 `authAnyOf(authManage(...), authPat(...))`），同时受边缘 `ipBlocker (-800)` + `tokenBucket (-700)` 保护；
- **可审计与可止血**：每个脚本对应独立 PAT，可在 `node-account` 查看 `last_used_time / last_used_ip` 并随时一键吊销；如账号降权或禁用，令牌在 30 秒缓存失效（或即时失效）后自动失权。
- **访问日志归因增强（可选）**：在 [`traceAndAccessPlugin.js`](../src/api/core/plugins/traceAndAccessPlugin.js) 或 `AuthEngine` 中，对 `pat` 鉴权通过的请求记录精简归因信息（如 `pat=<tokenPrefix> uid=<uid>`），绝不打印明文令牌。

---

## 四、媒体入库与过滤规则路由改造清单

涉及的 5 条接口全部保持**内网 `allowCIDR` 不变**（其中 `/media/display/videos/checkPolicy` 原本未配 `allowCIDR`，建议确认是否保持现状或同步限定内网）：

| 模块文件 | 路由 | 现行策略 | 目标策略 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| [`videoManageApi.js`](../src/api/routes/media/manage/videoManageApi.js) | `POST /media/manage/videos/preCheck` | `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))` | `authAnyOf(authManage(MEDIA_MANAGE), authPat(MEDIA_INGEST) [, authService('media-ingest')])` | 视频入库前置检查 |
| [`videoManageApi.js`](../src/api/routes/media/manage/videoManageApi.js) | `POST /media/manage/videos/create` | `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))` | `authAnyOf(authManage(MEDIA_MANAGE), authPat(MEDIA_INGEST) [, authService('media-ingest')])` | 创建视频入库任务 |
| [`policyManageApi.js`](../src/api/routes/media/manage/policyManageApi.js) | `POST /media/manage/policy/addRule` | `authManage(MEDIA_MANAGE)` | `authAnyOf(authManage(MEDIA_MANAGE), authPat(MEDIA_INGEST) [, authService('media-ingest')])` | 添加过滤规则 |
| [`policyManageApi.js`](../src/api/routes/media/manage/policyManageApi.js) | `POST /media/manage/policy/removeRule` | `authManage(MEDIA_MANAGE)` | `authAnyOf(authManage(MEDIA_MANAGE), authPat(MEDIA_INGEST) [, authService('media-ingest')])` | 删除过滤规则 |
| [`mediaDisplayApi.js`](../src/api/routes/media/mediaDisplayApi.js) | `POST /media/display/videos/checkPolicy` | `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))` | `authAnyOf(authManage(MEDIA_MANAGE), authPat(MEDIA_INGEST) [, authService('media-ingest')])` | 批量校验视频过滤规则 |

> **外部脚本调用示例（改造后）**：
> ```bash
> curl -X POST https://server.vinoxm.top/media/manage/policy/addRule \
>   -H "Content-Type: application/json" \
>   -H "Authorization: Bearer mbt_xxxxxxxx_yyyyyyyy" \
>   -d '{"category":"...","type":1,"value":"...","operator":"1"}'
> ```
> 只需传标准 `Authorization: Bearer mbt_...`，**无需再传 `secret`、`client-id`、`client-secret`、`device-id`**。

---

## 五、已确认的决策记录

1. **直接下线旧 `authService('media-ingest')`（选项 2）**：5 条媒体入库与过滤规则路由统一采用 `authAnyOf(authManage(PERMISSION.MEDIA_MANAGE), authPat(PERMISSION.MEDIA_INGEST))`，不再保留共享静态 `secret` 的 `service` 回落分支。
2. **`/media/manage/policy/getRules` 不开放 PAT**：保持纯 `authManage(PERMISSION.MEDIA_MANAGE)`。

---

## 六、实施 Checklist

- [x] **Step 1：权限词表与 PAT 校验增强**
  - [`permissionConst.js`](../src/modules/account/constants/permissionConst.js)：新增 `PERMISSION.MEDIA_INGEST`（`patIssuable: true`），更新 `MEDIA_MANAGE.implies` 包含 `MEDIA_INGEST`；
  - [`apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js)：在 `API_TOKEN_SCOPES` 补充 `MEDIA_INGEST`；
  - [`apiTokenService.js`](../src/modules/account/service/apiTokenService.js)：`verifyApiToken` 返回值补充 `uname: access.uname`。
- [x] **Step 2：`AuthEngine`、`authPolicyUtil`、`needSecretGuard` 与类型定义**
  - [`types/routeTypes.d.ts`](../types/routeTypes.d.ts)：扩展 `ApiActorType`（`'pat'`）、`ApiAuthMode`（`'pat'`）、`ApiActor`（`isPat / tokenId / tokenName / tokenPrefix`）；
  - [`authPolicyUtil.js`](../src/modules/account/utils/authPolicyUtil.js)：新增 `authPat(permissions, extra)`、`assertValidPatPermissions` 与 `policyAllowsPat`；
  - [`authEngine.js`](../src/api/core/authEngine.js)：支持 `mode: 'pat'` 编译期 Fail-Fast 审计、运行期 `resolvePatActor` / `verifyApiToken` 核验与实时交集授权、`anyOf` 防 `Bearer mbt_` 伪造回落 `service`；
  - [`guards/index.js`](../src/api/core/guards/index.js)：`needSecret` 守卫在启动编译期针对显式包含 `pat` 分支的路由，请求携带 `Bearer mbt_` 时自动豁免前端静态 `secret`。
- [x] **Step 3：媒体入库与过滤规则路由接线**
  - 更新 [`videoManageApi.js`](../src/api/routes/media/manage/videoManageApi.js)（`/preCheck`、`/create`）、[`policyManageApi.js`](../src/api/routes/media/manage/policyManageApi.js)（`/addRule`、`/removeRule`，`/getRules` 保持纯 `authManage`）、[`mediaDisplayApi.js`](../src/api/routes/media/mediaDisplayApi.js)（`/videos/checkPolicy`）统一接入 `authAnyOf(authManage(PERMISSION.MEDIA_MANAGE), authPat(PERMISSION.MEDIA_INGEST))`；
  - 同步更新 [`node-manage/src/constants/permissionConst.js`](../../node-manage/src/constants/permissionConst.js) 并通过 `npm run build`。
- [x] **Step 4：自动化测试与指引文档更新**
  - 新增 [`test/httpPatAuth.test.js`](../test/httpPatAuth.test.js) 覆盖启动期 Fail-Fast、`media:ingest` 签发与最小权限、免 `secret` 调用、非 PAT 路由阻断（`400`/`401`）、防回落 `service`、公网纯 PAT 路由、降权 `403` / 禁用 `401` / 吊销 `401`；
  - 更新 [`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js) 纳入 `mode: 'pat'` 审计断言；
  - 更新 [`src/api/routes/README.md`](../src/api/routes/README.md)、[`src/modules/account/README.md`](../src/modules/account/README.md) 与 [`todo/Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md) §10.1；
  - 全套 `node-server` 隔离单测 **41 / 41** 通过。
- [ ] **Step 5：外部脚本切换联调**：在 `node-account` 为外部脚本签发仅含 `media:ingest` 的 PAT，将外部脚本请求头切换为 `Authorization: Bearer mbt_...` 并实测验证。
