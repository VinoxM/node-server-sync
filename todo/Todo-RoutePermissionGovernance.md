# `ApiServer` 鉴权引擎与全站路由权限治理设计 (`node-server`)

> 本文档规划 `node-server` 的全站接口权限体系升级方案：
> 1. **底座重构**：依托纯净微内核 `#http`（`HttpKernel`，[`src/core/http/`](../src/core/http/)）与 `node-server` 宿主插件体系（[`src/api/core/plugins/`](../src/api/core/plugins/)），彻底移除旧版可禁用的 `src/api/filters/` 与 `api.filterDisabled`；独立抽离协议无关的 `AuthEngine` 与统一不可变主体 `req.actor`，通过 `rbacAuthPlugin`（`GUARD_ORDER.AUTH`）作为不可绕过的强制守卫接入，实现 Fail-Closed 安全兜底与启动期策略预编译；
> 2. **模型进化**：不另造双轨字段，**就地升级既有 `needAuth`** 支持正交可组合策略（显式公开 / 可选登录 / 服务通道 / 细粒度权限 / 条件追加权限 / `anyOf` OR 组合）与模块级 `defaults` 继承，并打通路由层（BFLA）与业务对象层（BOLA）两层鉴权；
> 3. **全站收口与防漏守门**：完成全站 **37 个路由模块 / 229 个 HTTP 接口** 的权限接线、堵住媒体私密域越权旁路，并通过自动化审计单测锁死防回退。
>
> 关联文档：[`Todo-ApiServerLifecycle.md`](./Todo-ApiServerLifecycle.md)、[`Todo-HttpKernelExtraction.md`](./Todo-HttpKernelExtraction.md)、[`Todo-AccountRoleAuth.md`](./Todo-AccountRoleAuth.md)、[`Todo-RbacHardening.md`](./Todo-RbacHardening.md)、[`Todo-InsideThemeAuth.md`](./Todo-InsideThemeAuth.md)、[`Todo-UnifiedDeviceAuth.md`](./Todo-UnifiedDeviceAuth.md)

---

## 一、背景与现状诊断

对 `src/api/` 管线与 `src/api/routes/` 下全部 37 个路由模块（229 个接口）盘点后，存在 5 个核心架构与安全缺口：

| 痛点类别 | 现状事实 | 核心风险 |
| :--- | :--- | :--- |
| **1. 鉴权是可禁用的外挂 Filter（Fail-Open）** | [`src/api/index.js`](../src/api/index.js) 通过目录扫描加载 `src/api/filters/`，且所有 filter 均可被 `api.filterDisabled` 或 `disabled: true` 静默跳过 | 配置误写或加载异常即导致**全站鉴权静默失效**；路由注册期无法预编译校验策略；依赖魔数 `order` 排序契约脆弱；WebSocket/SSE/业务层无法共享同一套鉴权底座 |
| **2. 细粒度权限在路由层几乎空转** | 229 个接口中仅 **4 个** 显式声明 `permissions`（集中于 `authApi.js` 与 `apiTokenApi.js`）；约 **164 个** 仅停留在 `needAuthSingleClient.*` | 后台全靠 `CLIENT_REQUIRED_PERMISSIONS[MANAGE] = [MANAGE_ACCESS]` 兜底，一旦下发受限子角色即发生**跨模块横向越权**；已定义的 `OPS_*` / `ARP_*` / `ANIME_MANAGE` / `MEDIA_*` / `TODO_*` 权限点大面积闲置 |
| **3. 媒体私密域存在真实越权旁路（BOLA）** | [`mediaCheckSupporter.js`](../src/modules/media/supporter/mediaCheckSupporter.js) 的 `needAuthWhenInside()` 未绑定 `PERMISSION.MEDIA_INSIDE`；`ensureVideoAccess()` 直接手调 `decodeAuthorization(req)`，跳过 `resolveUserAccess()` 与 RBAC 校验 | **任意普通登录用户（`user` 角色）** 可访问 `inside=1` 列表、私密收藏/进度，并凭 `videoId` 直接读取私密视频详情、播放源与弹幕；已禁用账号亦未被拦截 |
| **4. 缺少可选鉴权与统一主体上下文** | `needAuth` 未配置或 `when()` 返回 `false` 时过滤器直接跳过，不解析 Token | 业务代码（`animeApi`、`mediaDisplayApi`、`ensureVideoAccess` 等）到处手写 `decodeAuthorization(req)`，重复解析且绕过账号状态与权限展开 |
| **5. 61 个无 `needAuth` 接口语义混杂** | 游客公开接口、内网机器回调、人机混用接口，以及 `node-manage` 实际调用但未带认证头的 **18~21 个后台接口** 全部混为 `needAuth === undefined` | 无法区分“有意放行”与“遗漏鉴权”，且不能在前端未补齐 Token 前盲目开启强校验（否则引发前端 401） |

---

## 二、底座升级：`#http` 微内核五阶段管线 + `AuthEngine` + `req.actor`

> 注：本治理启动初期曾以 `src/api/core/pipeline/` + `src/api/filters/` 过渡，随后已通过 [`Todo-ApiServerLifecycle.md`](./Todo-ApiServerLifecycle.md) 与 [`Todo-HttpKernelExtraction.md`](./Todo-HttpKernelExtraction.md) 完成彻底演进——旧 `src/api/filters/`、`src/api/core/pipeline/`、`types/filterTypes.d.ts` 与 `api.filterDisabled` 已全部物理清除，下文描述当前现行架构。

### 2.1 请求生命周期架构：`HttpKernel` 微内核 + `node-server` 宿主插件装配

请求处理由零宿主依赖的 [`HttpKernel`](../src/core/http/httpKernel.js)（别名 `#http`）编排标准五阶段生命周期，[`ApiServer`](../src/api/apiServer.js) 作为薄外壳通过 [`installNodeServerPlugins()`](../src/api/core/plugins/index.js) 静态装配全部 `node-server` 核心能力（严禁通过全局黑名单静默跳过，按需能力如 `ipBlocker` / `tokenBucket` / `awaitRssUpdatingGuard` 各自通过 `enabled()` 细粒度开关控制）：

```mermaid
flowchart TD
    Req["HTTP Request"] --> Stage0["Stage 0: 停机排水 & Trace/Access\n(HttpKernel draining -> 503 | traceAndAccessPlugin)"]
    Stage0 --> Edge["Stage 1a: Edge Guards (edgeGuardsPlugin)\nGUARD_ORDER: API_DISABLED(-1000) -> ALLOW_HOSTS(-900) -> IP_DISABLED(-800) -> TOKEN_BUCKET(-700) -> NEED_SECRET(-600)"]
    Edge --> Auth["Stage 1b: RBAC Auth Guard (rbacAuthPlugin, order: -500)\nAuthEngine 预编译 needAuth 策略 -> 注入不可变 req.actor (+ req.userInfo)"]
    Auth --> BizGuard["Stage 1c: Business Guards (src/api/guards/, order: 0)\n如 awaitRssUpdatingGuard"]
    BizGuard --> Conv["Stage 2: MessageConverters (#http 内建)\nJSON / Form / Multipart / Text 协议解析"]
    Conv --> Inter["Stage 3: HandlerInterceptors (routeHooksPlugin)\n路由级 preCheck -> preHandle (启动期自裁剪)"]
    Inter --> Handler["Stage 4: Route Callback & ResponseCodec\n业务逻辑 -> envelopeCodecPlugin 统一 resolve / reject"]
```

**核心组件与现行目录归属**：

| 职责分层 | 现行路径 | 说明 |
| :--- | :--- | :--- |
| **纯净 HTTP 微内核** | [`src/core/http/`](../src/core/http/)（`#http`） | `HttpKernel`、`routeCompiler.js`（仅按 `order` 排序 + 对 `Guard` 与 `HandlerInterceptor` 均执行启动期 `compile(route)` 自裁剪）、`messageConverters.js`、`defaultCodecs.js`、`defineHelpers.js` |
| **协议无关鉴权引擎** | [`src/api/core/authEngine.js`](../src/api/core/authEngine.js) | `AuthEngine` / `defaultAuthEngine` / `ANONYMOUS_ACTOR` / `resolveRequestActor`，负责策略编译、RBAC 求值与 `req.actor` 注入 |
| **宿主插件装配层** | [`src/api/core/plugins/`](../src/api/core/plugins/) | `installNodeServerPlugins()` 统一安装 `traceAndAccessPlugin`、`envelopeCodecPlugin`、`edgeGuardsPlugin`、`rbacAuthPlugin`、`routeHooksPlugin`、`wsUpgradePlugin` |
| **边缘守卫与优先级常量** | [`src/api/core/guards/index.js`](../src/api/core/guards/index.js) | 定义 `GUARD_ORDER`（`API_DISABLED:-1000` / `ALLOW_HOSTS:-900` / `IP_DISABLED:-800` / `TOKEN_BUCKET:-700` / `NEED_SECRET:-600` / `AUTH:-500` / `BUSINESS:0`）与边缘守卫模块 |
| **业务扩展 Guard 目录** | [`src/api/guards/`](../src/api/guards/) | 动态加载的业务横切守卫（当前为 [`awaitRssUpdatingGuard.js`](../src/api/guards/awaitRssUpdatingGuard.js)，使用 `defineGuard` + `enabled()` 热开关），排序位于 `GUARD_ORDER.AUTH` 之后 |
| **生命周期类型声明** | [`types/lifecycleTypes.d.ts`](../types/lifecycleTypes.d.ts) | 定义 `ApiGuardModule`、`ApiHandlerInterceptor`、`ApiMessageConverter`、`HttpKernelPlugin` 等核心契约 |

> **关键约束**：`src/api/index.js` 中的 `getApiGuards()` 仅扫描 `src/api/guards/` 下的业务扩展守卫；`ApiServer` 即使独立实例化（如在单元测试中 `new ApiServer()`），在 `initialize()` 时也会通过 `installNodeServerPlugins()` **天然装配完整的边缘守卫、`rbacAuthPlugin`（`AuthEngine`）、`routeHooksPlugin` 与统一编解码器**，不会出现“忘了扫描目录就没有鉴权”的隐患。

---

### 2.2 独立鉴权引擎 `AuthEngine`（`src/api/core/authEngine.js`）

将鉴权从 HTTP 传输层抽离为协议无关的核心引擎，通过 [`rbacAuthPlugin.js`](../src/api/core/plugins/rbacAuthPlugin.js)（`order: GUARD_ORDER.AUTH`）接入 `HttpKernel`，承担**启动期编译**与**运行期求值**两大职责：

#### 1. 启动期职责：`compileRouteAuth(uniqueKey, routeConfig)`
在 `rbacAuthPlugin` 的 `compile({ uniqueKey, config })` 阶段（`HttpKernel` 挂载每条路由时）执行，亦可供审计单测直接调用：
1. **默认拒绝检查（Default Deny）**：
   - 若 `routeConfig.needAuth === undefined`，读取配置 `api.authAuditMode`（已注册于 [`src/common/config/schemas/apiSchema.js`](../src/common/config/schemas/apiSchema.js)，默认 `'warn'`，生产收口完成或测试环境可设为 `'strict'`）：
     - `'warn'`：记录 `__log.warn('[AuthEngine] Route missing explicit needAuth declaration: ...')` 并记入自省审计清单；
     - `'strict'`：直接抛出启动异常阻断服务启动。
2. **策略树预编译、合法性校验与 `public` 零开销快路径**：
   - 归一化布尔值、单对象、`anyOf` 分支数组与 `conditionalPermissions` 列表；
   - 递归校验每一处声明的 `permissions` 均非空且全部存在于 `ALL_PERMISSION_CODES`（不允许传入 `*` 或未注册字符串），非法即 **fail-fast 抛错**；
   - 预计算标志位并冻结为 `compiledAuthPolicy`，运行期零重复反射判断；
   - 当编译结果为单一 `mode: 'public'` 时，`rbacAuthPlugin` 的 `compile()` 直接返回轻量快路径守卫 `(req) => { req.actor = ANONYMOUS_ACTOR; }`，跳过 `createAuthRequestContext` 请求头克隆冻结与 IP/Host 解析，消除高频公开接口（如图片代理、头像）的每请求额外开销。

#### 2. 运行期职责：`authenticateAndAuthorize(req, compiledPolicy, routeConfig)`
1. **构造不可变请求上下文** `authReqCtx = { requestHeaders, requestQuery, requestParams, realIp, host }`；
2. **按编译后的策略求值**：
   - `mode: 'public'`：不强制认证，直接注入匿名 `req.actor`（经 `rbacAuthPlugin` 快路径无需进入完整求值）；
   - `mode: 'service'`：校验机器凭据（依赖 `allowCIDR` / `needSecret` / 自定义 `serviceCheck`），通过后注入 `type: 'service'` 的 `req.actor`；
   - `mode: 'optional'`：若请求携带认证头则执行完整 `resolveUserActor(req)`（含 `resolveUserAccess` 与账号启用检查），若无认证头或无效凭据则优雅回落为匿名 `req.actor`（注：若携带了已禁用账号的有效 Token 仍会抛出 `403` 拦截）；
   - `mode: 'required'`（含既有 `needAuth: true` 或 `{ clients, permissions, roles, when, conditionalPermissions, verify }`）：
     - 若配有 `when(ctx)` 且返回 `false`：若同时开启 `optionalWhenSkipped: true`（默认开启，便于公开/私密双模接口拿到已登录态），按 `optional` 尝试解析 `req.actor`；否则注入匿名 `req.actor` 放行；
     - 否则执行完整五层校验：Token & `clients` (401) -> `resolveUserAccess` 存在性 (401) & `isActive` (403) -> `CLIENT_REQUIRED_PERMISSIONS` 基线 (403) -> `permissions` (403) -> `roles` (403) -> `conditionalPermissions`（命中 `when` 时追加校验，403）-> `verify` (401 / 自定义抛出 403)；
   - `anyOf: [...]`（OR 组合策略）：按声明顺序依次评估各分支，**任一分支通过即放行**并挂载对应分支产出的 `req.actor`；**防降级保护**：一旦前置非 `service` 分支已识别出有效登录用户（或因账号禁用/无权限返回 `403`）但被拒绝，则**禁止继续回落至后续 `mode: 'service'` 分支**（防止无权限或已禁用用户借双通道接口的 `service` 分支绕过 RBAC 校验，同时不影响多用户分支 OR 组合如 `authAnyOf(authPermA, authPermB)`）；若全部分支失败，优先抛出最具体的拒绝错误（`403` 优于 `401`）。
3. **统一挂载 `req.actor` 与向后兼容 `req.userInfo`**：
   - 无论哪种模式，通过后 `req.actor` **保证存在且不可变**；
   - 当 `actor.type === 'user'` 时，同步赋值 `req.userInfo = { ...actor.userInfo }`（保持 100% 兼容既有路由与设备活跃时间刷新 `touchDeviceActiveTime`）。

#### 3. 多协议与单测复用
- `AuthEngine` 导出底层能力 `resolveRequestActor(req)`，可供：
  - [`wsUpgradePlugin.js`](../src/api/core/plugins/wsUpgradePlugin.js) 的 WebSocket `upgrade` 握手统一鉴权；
  - [`src/api/sse/notification.js`](../src/api/sse/notification.js) 直接复用 `req.actor`；
  - `ApiServer.initialize({ authEngine })` 支持测试注入替身实例。

---

### 2.3 统一主体抽象 `req.actor`（打通 BFLA + BOLA 两层鉴权）

在 [`types/routeTypes.d.ts`](../types/routeTypes.d.ts) 中定义不可变主体接口 `ApiActor`：

```ts
export type ApiActorType = 'anonymous' | 'user' | 'service';

export interface ApiActor {
  readonly type: ApiActorType;
  readonly isAuthenticated: boolean;
  readonly isUser: boolean;
  readonly isService: boolean;
  readonly uid: number | null;
  readonly uname: string | null;
  readonly clientId: string | null;
  readonly deviceId: string | null;
  readonly serviceName: string | null;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  /** 原始兼容载荷（仅 user 态非空） */
  readonly userInfo: Readonly<UserInfo> | null;

  /** 是否具备全部指定权限点（内部走 hasAllPermissions） */
  can(permissions: string | ReadonlyArray<string>): boolean;
  /** 是否具备任一指定角色 */
  hasRole(roles: string | ReadonlyArray<string>): boolean;
  /** 断言已登录用户，否则抛 401 */
  assertAuthenticated(msg?: string): void;
  /** 断言客户端在白名单内，否则抛 401 */
  assertClient(clients: ReadonlyArray<string>, msg?: string): void;
  /** 断言具备全部指定权限点：未登录抛 401，已登录无权限抛 403 */
  assertCan(permissions: string | ReadonlyArray<string>, msg?: string): void;
}
```

**两层鉴权职责分离**：
- **路由层（`AuthEngine` — 防 BFLA 功能级越权）**：拦截没有资格进入接口的请求（客户端不符、缺少 `MEDIA_MANAGE` / `ARP_SHUTDOWN` 等）；
- **业务/领域层（面向 `req.actor` — 防 BOLA 对象级越权）**：例如查询单条视频后发现属于私密分类，直接执行：
  ```js
  req.actor.assertClient(allowedClients);
  req.actor.assertCan(PERMISSION.MEDIA_INSIDE);
  ```
  不再手写 `decodeAuthorization(req)`，彻底杜绝绕过 `resolveUserAccess()`、跳过账号禁用态或漏查权限的隐患。

---

## 三、就地进化 `needAuth` 与模块级 `defaults`

不引入平行字段，继续保留 **`needAuth` 作为全站路由唯一鉴权声明入口**，保持 100% 向后兼容。

### 3.1 `needAuth` 增量类型扩展（[`types/routeTypes.d.ts`](../types/routeTypes.d.ts)）

```ts
export interface ApiConditionalPermission {
  /** 条件断言：返回 true 时追加校验 permissions（可基于 headers / query / params / userInfo） */
  when: (ctx: ApiAuthVerifyContext) => boolean;
  /** 条件命中时额外要求的细粒度权限点（AND 语义，缺失返回 403） */
  permissions: string | ReadonlyArray<string>;
}

export interface ApiNeedAuthConfig {
  /**
   * 鉴权模式（省略时沿用原有推断语义：只要配置了 clients/permissions/roles/when/verify 即为 'required'）
   * - 'public': 显式声明游客可访问（注入 anonymous actor）
   * - 'optional': 尝试解析用户态并注入 actor，无凭据不拦截（适合登录态增强或 BOLA 资源级动态鉴权接口）
   * - 'service': 机器 / 内网脚本 / Webhook 通道（需配合 allowCIDR / needSecret / serviceCheck）
   * - 'required': 强制用户认证与 RBAC 鉴权（默认）
   */
  mode?: 'public' | 'optional' | 'service' | 'required';
  /** 服务通道标识名（仅 mode='service' 时用于 actor.serviceName 与审计日志） */
  serviceName?: string;
  /** 服务通道可选自定义凭据校验（如独立 Header Secret / Webhook 签名） */
  serviceCheck?: (ctx: ApiAuthRequestContext) => boolean | Promise<boolean>;
  /** OR 组合分支：任一子策略通过即放行（例如：后台管理员 OR 内网入库脚本） */
  anyOf?: ReadonlyArray<ApiNeedAuthConfig>;

  // ---- 既有字段完全保留 ----
  clients?: ReadonlyArray<string>;
  permissions?: string | ReadonlyArray<string>;
  roles?: ReadonlyArray<string>;
  when?: (ctx: ApiAuthRequestContext) => boolean;
  /** 当 when() 返回 false 时，是否顺带尝试 optional 解析已登录用户并填充 req.actor（默认 true） */
  optionalWhenSkipped?: boolean;
  /** 已通过基础认证后，按请求/主体条件动态追加校验的细粒度权限点 */
  conditionalPermissions?: ReadonlyArray<ApiConditionalPermission>;
  verify?: (ctx: ApiAuthVerifyContext) => boolean | Promise<boolean>;
}
```

### 3.2 统一策略构造库（`src/modules/account/utils/authPolicyUtil.js`）

提供一组轻量、返回冻结 `ApiNeedAuthConfig` 对象的工厂函数，替代在路由中裸写 `needAuthSingleClient.MANAGE`：

| 构造器 | 产出的 `needAuth` 语义 | 适用场景 |
| :--- | :--- | :--- |
| `authPublic()` | `{ mode: 'public' }` | 纯游客公开接口（登录、图片代理、公开季番列表） |
| `authOptional(extra?)` | `{ mode: 'optional', ...extra }` | 游客可访但登录态增强 / 需在业务层做 BOLA 对象鉴权的接口（`/anime/search`、`/media/display/getVideoDetail`） |
| `authService(serviceName?, extra?)` | `{ mode: 'service', serviceName, ...extra }` | 内网脚本 / 下载器回调 / Webhook（必须搭配 `allowCIDR` / `needSecret` / `serviceCheck`） |
| `authAuthenticated(clients?, extra?)` | `{ mode: 'required', clients, ...extra }` | 仅需登录态、按 `uid` 隔离本人数据的接口（个人收藏、进度、Vault、Profile、Sessions） |
| `authManage(permissions, extra?)` | `{ mode: 'required', clients: [MANAGE], permissions, ...extra }` | 所有 `node-manage` 后台专属受控接口（支持附加 `roles`、`conditionalPermissions`） |
| `authPermission(clients, permissions, extra?)` | `{ mode: 'required', clients, permissions, ...extra }` | 非 `MANAGE` 或多端需细粒度权限的接口（如 Magic Book Todo、双端共享接口） |
| `authAnyOf(...branches)` | `{ anyOf: branches }` | 正交 OR 组合策略（例如 `authAnyOf(authManage(PERMISSION.MEDIA_MANAGE), authService('media-ingest'))`） |

> **加载期防错**：`authManage` 与 `authPermission` 在调用时即校验 `permissions` 非空且每个权限码均存在于 `ALL_PERMISSION_CODES` 中，拼写错误会在模块导入瞬间报错。

### 3.3 `defineRoutes` 模块级 `defaults` 继承机制

在 [`types/routeTypes.d.ts`](../types/routeTypes.d.ts) 与 [`src/api/apiServer.js`](../src/api/apiServer.js) 中支持模块级 `defaults`：

```ts
export type ApiRouteDefaults = Partial<Omit<ApiRouteConfig, 'method' | 'path' | 'callback'>>;

export type ApiRouteModule = {
  basePath?: string;
  /** 模块内所有路由的默认配置（浅合并，单条路由显式声明优先） */
  defaults?: ApiRouteDefaults;
} & {
  [path: `/${string}`]: ApiRouteConfig;
};
```

**合并规则（`HttpKernel.addRoutes` / `ApiServer.addApiMapping`）**：
- 仅遍历以 `/` 开头的路由键，执行纯净浅合并 `{ ...defaults, ...rawConfig }`（内核层不感知任何宿主字段）；
- 若单条路由需跳过从 `defaults` 继承的签名校验，显式声明 `ignoreSecret: true`（由宿主 `edgeGuardsPlugin` 中的 `needSecretGuard` 识别并自裁剪跳过）或显式覆写 `needSecret: undefined`；
- 只读自省方法 `apiServer.getApiMappings()`（转发 `kernel.getRoutes()`）返回全部已注册路由，供审计单测与运维排查使用。

**使用效果示例（[`videoManageApi.js`](../src/api/routes/media/manage/videoManageApi.js)）**：

```js
export default defineRoutes({
    basePath: '/media/manage/videos',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE)
    },
    '/preCheck': {
        method: POST,
        // 明确表达：后台管理员 OR 内网入库脚本
        needAuth: authAnyOf(authManage(PERMISSION.MEDIA_MANAGE), authService('media-ingest')),
        preCheck: (req) => checkBodyKeysNotBlank(req, ['category', 'author']),
        callback: (req) => checkVideoCanAdd(req.body)
    },
    '/delete': {
        method: POST, // 自动继承 allowCIDR + needSecret + MANAGE + MEDIA_MANAGE
        preCheck: (req) => checkBodyKeyNotBlank(req, 'id'),
        callback: (req) => removeVideo(req.body['id'])
    }
});
```

---

## 四、媒体私密域越权修复与权限词表微调

### 4.1 媒体私密域彻底收口（[`mediaCheckSupporter.js`](../src/modules/media/supporter/mediaCheckSupporter.js) + [`mediaDisplayApi.js`](../src/api/routes/media/mediaDisplayApi.js)）

1. **升级 `needAuthWhenInside(clients, extraPermissions?)`**：
   - `when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1`
   - `optionalWhenSkipped: true`（普通主题下若已登录仍自动注入 `req.actor`，无需业务层手调 `decodeAuthorization`！）
   - `permissions: [PERMISSION.MEDIA_INSIDE, ...extraPermissions]`
   - 结果：普通主题继续游客放行 + 登录态增强；切换私密主题（`inside=1`）强制要求 `media:inside`，普通 `user` 返回 `403`。
2. **重构 `ensureVideoAccess(req, videoId, allowedClients)`（标准 BOLA 对象级断言）**：
   - 对应路由（`/getVideoDetail`、`/getSources`、`/getBarrage`、`/getVideoPlaylists`）统一配置 `needAuth: authOptional()`；
   - `ensureVideoAccess` 查询视频所属分类，若 `row.type === MEDIA_CATEGORY_TYPE.INSIDE`：
     - 优先使用 `req.actor`（若单测/独立调用未经过 `AuthEngine`，兜底调用 `resolveRequestActor(req)`）；
     - 依次校验 `actor.assertAuthenticated()` (401) -> `actor.assertClient(allowedClients)` (401) -> 若 `clientId` 属特权客户端校验基线权限 (403) -> `actor.assertCan(PERMISSION.MEDIA_INSIDE)` (403)。
3. **封堵带 `inside=1` 的个人登录态接口**：
   - `/getFavoritesVideo`、`/getFavoritesAuthor`、`/getUserPlayHistory`、`/saveProgress`、`/getProgress`、`/delProgress`、`/clearProgress` 配置：
     ```js
     needAuth: authAuthenticated([NEED_AUTH_CLIENT.MEDIA], {
         conditionalPermissions: [insideConditionalPermission] // inside === 1 -> PERMISSION.MEDIA_INSIDE
     })
     ```
   - 全部 callback 改为直接读取 `req.actor.uid` / `req.userInfo`，移除 13 处冗余 `await decodeAuthorization(req)`。
   - `/addFavorites`、`/removeFavorites`、`/checkFavorites` 在 `targetType === VIDEO` 场景下可选校验目标视频私密访问权，防止通过收藏接口探测私密视频存在性。

### 4.2 权限点词表与预置角色微调评估

复核 [`permissionConst.js`](../src/modules/account/constants/permissionConst.js) 现有 16 个权限点，仅建议评估补充 1 组系统运维权限（见第九章决策点 2）：
- 可选新增 `OPS_SYSTEM_READ`（`'ops:system:read'`，`implies: [MANAGE_ACCESS]`，`patIssuable: false`）与 `OPS_SYSTEM_WRITE`（`'ops:system:write'`，`implies: [OPS_SYSTEM_READ]`，`patIssuable: false`），用于 `/common/getSupportedSshExecutors` 与 `/arp/reloadServers`（或精简复用现有 `MANAGE_ACCESS` / `ARP_SHUTDOWN`）。
- [`roleConst.js`](../src/modules/account/constants/roleConst.js) 当前维持 `admin` / `user` 两个预置角色不变；本治理完成后，即可随时零迁移开启注释中预留的 `media_trusted`、`anime_maintainer`、`homelab_guest` 等细粒度子角色。

---

## 五、防回退自动化守门机制（`test/routeAuthAudit.test.js`）

新增常驻单测 `test/routeAuthAudit.test.js`，自动加载全部 `src/api/routes/**/*.js` 并通过 `AuthEngine.compileRouteAuth()` 执行全量静态+编译期断言，锁死以下 **5 条硬性不变量**：

1. **禁止未声明 `needAuth` 的裸路由（Default Deny）**：每条路由（合并 `defaults` 后）必须显式声明 `needAuth`，禁止 `undefined`（Phase 2B 未联调项允许短期登记在 `PHASE_2B_PENDING_ROUTES` 白名单中跟踪，严禁新增未登记路由）。
2. **`MANAGE` 客户端路由必绑定细粒度权限**：凡是 `clients` 包含 `NEED_AUTH_CLIENT.MANAGE` 的路由（含 `anyOf` 分支内），必须显式声明非空 `permissions` 或 `conditionalPermissions`，禁止裸用 `needAuthSingleClient.MANAGE`。
3. **权限码合法性与禁通配符**：递归检查所有 `permissions` 与 `conditionalPermissions` 中的权限码必须全部存在于 `ALL_PERMISSION_CODES` 中，禁止传入 `*` 或拼写错误。
4. **`service` 通道必有防护**：凡是含 `mode: 'service'`（含 `anyOf` 分支内）的路由，必须至少具备 `allowCIDR`、`needSecret`（非 `ignoreSecret: true`）、`serviceCheck` 或显式秘钥 `preCheck` 之一，禁止无防护裸接口冒充服务通道。
5. **核心安全底座与遗留清零断言**：断言 `NODE_SERVER_EDGE_GUARD_MODULES` 与 `#http` 默认 `MessageConverter` 就绪，旧 `src/api/filters`、`src/api/core/pipeline`、`src/api/core/converters`、`src/api/core/lifecycle` 目录已彻底清除，且 `ApiServer` 独立启动始终强制执行 `rbacAuthPlugin`（Fail-Closed，见 [`test/authEnginePipeline.test.js`](../test/authEnginePipeline.test.js) 与 [`test/apiServerLifecycle.test.js`](../test/apiServerLifecycle.test.js)）。

---

## 六、全量 37 个路由模块权限治理矩阵

> 说明：
> - **`[需前端补Token]`**：经扫描兄弟仓库 `node-manage/src/api/` 确认，前端当前调用未包裹 `generateAuthOptions(options)`，须按第七章清单先升级 `node-manage` 再由后端切入强校验（Phase 2B）。
> - `admin` 持有 `PERMISSION.ALL ('*')`，Phase 1 与 Phase 2A 对现有管理员零破坏。

### 6.1 账号与令牌域（3 个模块，30 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`account/authApi.js`](../src/api/routes/account/authApi.js) (`/auth`) | `/login`, `/avatar/(\d+)$` | `authPublic()` | 公开登录与头像资源 |
| | `/logout`, `/checkAuth`, `/myAccess` | `authAuthenticated()` | 任意已登录用户；清理冗余 `decodeAuthorization` |
| | `/resetPassword`, `/account/*`, `/sessions/*`, `/devices/*` | `authAuthenticated(ACCOUNT_CLIENTS)` | 沿用既有 `needAccountAuth` 客户端白名单 |
| | `/admin/rbacMeta`, `/admin/listUsers` | `authManage(PERMISSION.USER_READ)` | 已接入 |
| | `/admin/updateUserRoles` | `authManage(PERMISSION.USER_MANAGE)` | 已接入 |
| | `/register`, `/admin/resetUserPassword`, `/admin/setUserStatus`, `/admin/renameUser`, `/admin/deleteUser` | `authManage(PERMISSION.USER_MANAGE, { roles: [USER_ROLE.ADMIN] })` | 已接入 |
| [`account/apiTokenApi.js`](../src/api/routes/account/apiTokenApi.js) (`/account/api-token`) | `/create`, `/scopes`, `/list`, `/revoke` | `authAuthenticated(API_TOKEN_CLIENTS)` | 业务层按 `req.actor.permissions` 实时裁切可签发 Scope |

### 6.2 运维监控、局域网设备与通信域（5 个模块，21 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`scheduleApi.js`](../src/api/routes/scheduleApi.js) (`/schedule`) | `/getJobSnapshots` | `authManage(PERMISSION.OPS_SCHEDULE_READ)` | Phase 1 立即接线（前端已带 Token） |
| | `/reloadJobs`, `/cancelJob`, `/resumeJob`, `/abortJob`, `/emitJob` | `authManage(PERMISSION.OPS_SCHEDULE_WRITE)` | Phase 1 立即接线（前端已带 Token） |
| [`arpApi.js`](../src/api/routes/arpApi.js) (`/arp`) | `/getWakeableServers` | `authManage(PERMISSION.ARP_READ)` | Phase 1 立即接线 |
| | `/wakeOnLan` | `authManage(PERMISSION.ARP_WAKE)` | Phase 1 立即接线 |
| | `/shutdownOnLan`, `/reloadServers` | `authManage(PERMISSION.ARP_SHUTDOWN)`（`/reloadServers` 待决策是否用 `OPS_SYSTEM_WRITE`） | Phase 1 立即接线 |
| [`summary/storageSummaryApi.js`](../src/api/routes/summary/storageSummaryApi.js) (`/summary`) | `/storage/doSummary` | `authManage(PERMISSION.OPS_STORAGE_WRITE)` | Phase 1 立即接线 |
| | `/storage/getLatestDimensions` | `authPublic()`（方案 A 二档：内网免登只读概览，`allowCIDR + needSecret`） | Phase 2B 直接声明 `authPublic()` |
| [`commonApi.js`](../src/api/routes/commonApi.js) (`/common`) | `/getSupportedSshExecutors` | `authManage(PERMISSION.OPS_SYSTEM_READ)` | **`[需前端补Token]`**（方案 A 三档：`node-manage` SSH 组件调用） |
| | `/reloadApplicationConfig`, `/resetTokenBucket`, `/resetIpBlocker`, `/cleanIpBlocker`, `/doNothing` | `authService('ops-internal')` | 内网运维脚本/探活（`allowCIDR + needSecret`） |
| | `/unblockIp` | `authService('ip-unblock')` | 公网应急解封（专用 `needSecret: 'common.unblocked'`） |
| [`sseEventApi.js`](../src/api/routes/sseEventApi.js) (根路径) | `/events` | `authService('sse-executor')` | 内网 `executor` SSE（`allowCIDR + query.secret`） |
| | `/events/notification` | `authAuthenticated()` | 频道内已有 `hasAllPermissions` 实时按权限分发通知 |

### 6.3 媒体前台展示、任务与录播域（3 个模块，40 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`media/mediaDisplayApi.js`](../src/api/routes/media/mediaDisplayApi.js) (`/media/display`) | `/getNewestCount`, `/searchVideos`, `/getCategories`, `/getAuthors`, `/getTags` | `needAuthWhenInside([MEDIA, MANAGE])`（`when(inside===1)` -> `MEDIA_INSIDE`，否则 `optional` 注入 `req.actor`） | **Phase 1 核心止血** |
| | `/getVideoDetail`, `/getSources`, `/getBarrage`, `/getVideoPlaylists` | `authOptional()` + 业务层 `ensureVideoAccess` 基于 `req.actor` 强校验 `MEDIA_INSIDE` | **Phase 1 核心止血（BOLA 对象级收口）** |
| | `/getFavoritesVideo`, `/getFavoritesAuthor`, `/getUserPlayHistory`, `/saveProgress`, `/getProgress`, `/delProgress`, `/clearProgress` | `authAuthenticated([MEDIA], { conditionalPermissions: [whenInside -> MEDIA_INSIDE] })` | **Phase 1 核心止血**，移除冗余 `decodeAuthorization` |
| | `/addFavorites`, `/removeFavorites`, `/checkFavorites` | `authAuthenticated([MEDIA])` | 复用 `req.actor.uid` |
| | `/getClientMatchers` | `authPublic()` | `node-media` 游客端与 `node-manage` 共用（`allowCIDR + needSecret`） |
| | `/videos/checkPolicy` | `authManage(PERMISSION.MEDIA_MANAGE)` 或 `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))` | **`[需前端补Token + 确认外部脚本]`** |
| [`media/mediaTaskApi.js`](../src/api/routes/media/mediaTaskApi.js) (`/media/task`) | `/onDownloadStart`, `/onDownloadComplete`, `/updateStorageStatus` | `authService('media-downloader')` | Aria2 / 下载器回调（`allowCIDR + needSecret`） |
| | `/toggleAria2Task` | `authManage(PERMISSION.MEDIA_MANAGE)` | Phase 2A 直接接线 |
| [`media/mediaBiliveApi.js`](../src/api/routes/media/mediaBiliveApi.js) (`/media/bilive`) | `/record/webhook` | `authService('bilive-webhook')` | 录播姬 Webhook（`allowCIDR`） |
| | `/record/initStreamVideo`, `/deleteStream`, `/uploadFileToMedia`, `/deletePhysicFile`, `/deleteFile`, `/closeReadyToEndStream`, `/autoSyncStream`, `/stopAutoSync` (8 个) | `authManage(PERMISSION.MEDIA_MANAGE)` | Phase 2A 直接接线（前端已带 Token） |
| | `/record/api/room`, `/api/file`, `/searchStream`, `/getStreamEndedEventData`, `/getBiliveRecordTags`, `/getStreamFiles` (6 个) | `authManage(PERMISSION.MEDIA_MANAGE)` | **`[需前端补Token + 未登录隐藏 biliveManage/streamRecord 路由]`**（方案 A 三档：`biliveRecord` 全模块收紧为登录 + `MEDIA_MANAGE`） |

### 6.4 媒体后台管理域（8 个模块，38 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`media/manage/authorManageApi.js`](../src/api/routes/media/manage/authorManageApi.js) | 全部 3 个接口 | `defaults`: `authManage(PERMISSION.MEDIA_MANAGE)` | 模块级 `defaults` 收口 |
| [`media/manage/categoryManageApi.js`](../src/api/routes/media/manage/categoryManageApi.js) | 全部 2 个接口 | `defaults`: `authManage(PERMISSION.MEDIA_MANAGE)` | 模块级 `defaults` 收口 |
| [`media/manage/tagManageApi.js`](../src/api/routes/media/manage/tagManageApi.js) | 全部 1 个接口 | `authManage(PERMISSION.MEDIA_MANAGE)` | Phase 2A 直接接线 |
| [`media/manage/optionsManageApi.js`](../src/api/routes/media/manage/optionsManageApi.js) | `/updateOne` | `authManage(PERMISSION.MEDIA_MANAGE)` | Phase 2A 直接接线 |
| | `/getAllOptions` | `authManage(PERMISSION.MEDIA_MANAGE)` | **`[需前端补Token + 未登录隐藏 mediaManage/options 路由]`**（方案 A 三档） |
| [`media/manage/playlistManageApi.js`](../src/api/routes/media/manage/playlistManageApi.js) | `/getByVideo`, `/getSearch`, `/videos` (3 个) | `needAuthWhenInside([NEED_AUTH_CLIENT.MANAGE])`（`/getByVideo` 叠加 `ensureVideoAccess`，`/videos` 叠加 `ensurePlaylistAccess` BOLA 校验） | 非私密支持未登录预览；私密主题/私密资源强制校验 `MANAGE + MEDIA_INSIDE` |
| | 其余 9 个管理/写接口 | `defaults`: `authManage(PERMISSION.MEDIA_MANAGE, { conditionalPermissions: [whenInside -> MEDIA_INSIDE] })` | 写操作强校验 `MEDIA_MANAGE`，私密主题叠加 `MEDIA_INSIDE` |
| [`media/manage/policyManageApi.js`](../src/api/routes/media/manage/policyManageApi.js) | `/getRules`, `/addRule`, `/removeRule` (3 个) | `defaults`: `authManage(PERMISSION.MEDIA_MANAGE)` | **`[需前端补Token]`**（方案 A 三档） |
| [`media/manage/storageManageApi.js`](../src/api/routes/media/manage/storageManageApi.js) | 6 个管理/写接口 | `defaults`: `authManage(PERMISSION.MEDIA_MANAGE)` | Phase 2A 直接接线 |
| | `/getInfo`, `/multiStatus` (2 个) | `authOptional([NEED_AUTH_CLIENT.MANAGE])` + `ensureVideoAccess(req, videoId, [MANAGE])` | **`[需前端补Token]`**（方案 A 一档：普通视频免登预览，私密视频强校验 `MANAGE + MEDIA_INSIDE`） |
| [`media/manage/videoManageApi.js`](../src/api/routes/media/manage/videoManageApi.js) | 5 个管理/写接口 | `defaults`: `authManage(PERMISSION.MEDIA_MANAGE)` | Phase 2A 直接接线 |
| | `/preCheck`, `/create` (2 个) | `authAnyOf(authManage(PERMISSION.MEDIA_MANAGE), authService('media-ingest'))` 或纯 `authManage(MEDIA_MANAGE)` | **`[需确认外部脚本 + 前端补Token]`**：有外部脚本则用 `authAnyOf` 原生双通道 |

### 6.5 番剧前台与 RSS 后台管理域（10 个模块，69 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`anime/animeApi.js`](../src/api/routes/anime/animeApi.js) (`/anime`) | `/search`, `/search.semantic`, `/calendar`, `/information` | `authOptional()` | 公开检索 + 自动注入 `req.actor` 附带用户收藏态（移除手写 `decodeAuthorization`） |
| | `/getUserFavorites`, `/getEpisodeSource`, `/getUserPlayHistory`, `/saveProgress`, `/delProgress`, `/clearProgress` | `authAuthenticated([ANIME])` | 本人数据隔离，复用 `req.actor` |
| [`anime/animeFavoritesApi.js`](../src/api/routes/anime/animeFavoritesApi.js) (`/anime/favorites`) | `/getUserSubscriptions`, `/userSubscription/add`, `/userSubscription/del` | `defaults`: `authAuthenticated([ANIME])` | 已随 `Todo-AnimeFavoritesMigration.md` 归位 `anime` 域并收紧至 `client-anime` |
| [`anime/animeImagesApi.js`](../src/api/routes/anime/animeImagesApi.js) | 全部 3 个图片代理接口 | `defaults`: `authPublic()` | 公开静态/代理图片 |
| [`anime/subjectApi.js`](../src/api/routes/anime/subjectApi.js) | `/getSeasons` | `authPublic()` | **`node-anime` 游客筛选页调用**，必须公开 |
| | 其余 12 个后台番剧管理接口 | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 收口 |
| [`anime/rss/rssApi.js`](../src/api/routes/anime/rss/rssApi.js) | 全部 8 个接口（含 `/getRssMatchers`, `/getEpisodeMatchers`） | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 全量收口 |
| [`anime/rss/rssEpisodeApi.js`](../src/api/routes/anime/rss/rssEpisodeApi.js) | 全部 7 个接口 | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 收口 |
| [`anime/rss/rssFontsApi.js`](../src/api/routes/anime/rss/rssFontsApi.js) | `/getAll`, `/addOne`, `/updateOne`, `/delOne` (4 个) | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 收口 |
| | `/getFonts` | `authPublic()` | 供播放器字体查询使用 |
| [`anime/rss/rssRegexApi.js`](../src/api/routes/anime/rss/rssRegexApi.js) | 全部 2 个接口 | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 收口 |
| [`anime/rss/rssResultApi.js`](../src/api/routes/anime/rss/rssResultApi.js) | 全部 6 个接口 | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 收口 |
| [`anime/rss/rssSubtitleApi.js`](../src/api/routes/anime/rss/rssSubtitleApi.js) | 全部 7 个接口（含 `/getSubtitleMatchers`） | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | 模块级 `defaults` 全量收口 |
| [`anime/rss/rssTaskApi.js`](../src/api/routes/anime/rss/rssTaskApi.js) | `/deleteTask`, `/deleteTaskBatch`, `/pauseTask`, `/resumeTask`, `/completeTask` (5 个) | `defaults`: `authManage(PERMISSION.ANIME_MANAGE)` | Phase 2A 直接接线 |
| | `/taskInfo` | `authAuthenticated([MANAGE, ANIME], { conditionalPermissions: [whenClientManage -> ANIME_MANAGE] })` | 双端共享：后台要求 `ANIME_MANAGE`，番剧端保持普通用户可读 |
| | `/addTask` | `authAuthenticated([ANIME])`（待确认是否收紧为 `ANIME_MANAGE`） | 番剧端触发补番任务 |
| | `/notifyComplete` | `authService('anime-downloader')` | 下载器回调（`allowCIDR + needSecret`） |

### 6.6 Magic Book 个人端域（5 个模块，19 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`magicBook/todoApi.js`](../src/api/routes/magicBook/todoApi.js) | `/snapshot` | `authPermission(MAGIC_BOOK_ALL_CLIENTS, PERMISSION.TODO_READ)` | `user` 角色默认持有，零破坏 |
| | `/import` | `authPermission(MAGIC_BOOK_ALL_CLIENTS, PERMISSION.TODO_WRITE)` | `user` 角色默认持有，零破坏 |
| [`magicBook/deviceApi.js`](../src/api/routes/magicBook/deviceApi.js) | 全部 3 个接口 | `authAuthenticated(既有白名单)` | 本人 `uid` 隔离 |
| [`magicBook/profileApi.js`](../src/api/routes/magicBook/profileApi.js) | 全部 4 个接口 | `defaults`: `authAuthenticated([MAGIC_BOOK])` | 本人 `uid` 隔离 |
| [`magicBook/syncApi.js`](../src/api/routes/magicBook/syncApi.js) | 全部 3 个接口 | `authAuthenticated(既有白名单)` | 本人 `uid` 隔离 |
| [`magicBook/vaultApi.js`](../src/api/routes/magicBook/vaultApi.js) | 全部 7 个接口 | `defaults`: `authAuthenticated([MAGIC_BOOK])` | 本人 `uid` 隔离 |

### 6.7 独立工具与第三方脚本域（3 个模块，12 个接口）

| 模块 (`basePath`) | 接口范围 | 目标 `needAuth` 策略 | 备注 |
| :--- | :--- | :--- | :--- |
| [`downloadApi.js`](../src/api/routes/downloadApi.js) (`/download`) | `/qbit/*` (4 个) | `defaults`: `authService('qbit-bridge')` | 内网下载调度器（`allowCIDR + needSecret`） |
| [`clashApi.js`](../src/api/routes/clashApi.js) (`/clash`) | `/subscribe`, `/concat` (2 个) | `defaults`: `authService('clash-sub')` | 内网代理订阅工具（`allowCIDR + needSecret`） |
| [`kuroApi.js`](../src/api/routes/kuroApi.js) (`/kuro`) | 全部 6 个接口 | `defaults`: `authService('kuro-tool')` | 独立库街区工具（专用 `needSecret`） |

---

## 七、跨仓库联调清单（Phase 2B 方案 A 分档收口 + `node-manage` 联动改造）

为兼顾 `node-manage`「内网未登录可只读预览普通内容」的使用体验与严格权限隔离，Phase 2B 剩留 18 条接口按 **方案 A 三档分级** 联调收口（发布顺序遵循**「前端先补发 Token / 隐藏受控路由与按钮 → 后端收口并清空 `PHASE_2B_PENDING_ROUTES`」**）：

### 7.1 接口分档与 `node-manage` 认证头清单

| 分档 | `node-manage` 文件 | 方法 / 路由范围 | 对应 `node-server` 路由与目标策略 | 前端改造要点 |
| :--- | :--- | :--- | :--- | :--- |
| **一档：对象级私密预览（BOLA）** | `src/api/mediaService.js` | `getStorageInfo`, `getMultiStorageStatus` | `/media/manage/storage/getInfo`, `/multiStatus` → `authOptional([MANAGE])` + `ensureVideoAccess(req, videoId, [MANAGE])` | **必改**：补 `generateAuthOptions`（未登录预览普通视频，已登录管理员可看私密视频） |
| **二档：非敏感内网只读概览** | `src/api/commonService.js` | `getLatestDimensions` | `GET /summary/storage/getLatestDimensions` → `authPublic()`（已有 `allowCIDR + needSecret`） | 可保持免登调用（无需阻断首页预览） |
| **三档：强登录 + `authManage`** | `src/api/animeService.js` | `getRssMatchers`, `getEpisodeMatchers`, `getSubtitleMatchers`, `getAll` (fonts) | `/anime/rss/*` 共 4 个只读管理接口 → `authManage(PERMISSION.ANIME_MANAGE)` | **必改**：补 `generateAuthOptions`（均仅在已登录的 `/anime` 管理页调用） |
| **三档：强登录 + `authManage`** | `src/api/commonService.js` | `getSupportedSshExecutors` | `GET /common/getSupportedSshExecutors` → `authManage(PERMISSION.OPS_SYSTEM_READ)` | **必改**：补 `generateAuthOptions` |
| **三档：强登录 + `authManage`** | `src/api/mediaService.js` | `getPolicyRules`, `addPolicyRule`, `removePolicyRule` | `/media/manage/policy/*` (3 个) → `authManage(PERMISSION.MEDIA_MANAGE)` | **必改**：补 `generateAuthOptions` |
| **三档：强登录 + `authManage`** | `src/api/mediaService.js` | `getAllOptions` | `/media/manage/options/getAllOptions` → `authManage(PERMISSION.MEDIA_MANAGE)` | **必改**：补 `generateAuthOptions` + 未登录隐藏 `mediaManage/options` 路由 |
| **三档：强登录 + `authManage`** | `src/api/mediaService.js` | `getBiliveStreams`, `getStreamEndedEventData`, `getBiliveStreamFiles`, `getBiliveRecordTags`, `getBiliveRecordApiRooms`, `getBiliveRecordApiFile` | `/media/bilive/record/*` (6 个) → `authManage(PERMISSION.MEDIA_MANAGE)` | **必改**：补 `generateAuthOptions` + 未登录隐藏 `biliveManage/streamRecord` 路由（整模块收紧） |
| **双通道前端补齐** | `src/api/mediaService.js` | `preCheckVideo`, `createVideo`, `checkPolicy` | `/media/manage/videos/preCheck`, `/create`, `/media/display/videos/checkPolicy`（已落 `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))`） | **建议补 `generateAuthOptions`**，让管理员操作以真实 `user` 主体记账 |
| **公开共用** | `src/api/mediaService.js` | `getClientMatchers` | `/media/display/getClientMatchers` → `authPublic()` | **无需修改**（`node-media` 游客端共用） |

### 7.2 `node-manage` 前端未登录态路由与按钮收敛清单

- `AuthorManager` 页面：`clean` 按钮未登录时隐藏（对应后端 `/media/manage/author/clean` 已要求 `authManage(PERMISSION.MEDIA_MANAGE)`）；
- `mediaManage/options` 页面路由：未登录时隐藏（菜单与路由守卫同步收紧）；
- `biliveManage/streamRecord` 页面路由：未登录时隐藏（菜单与路由守卫同步收紧，配合后端将 `mediaBiliveApi` 全部管理接口统一收紧为登录 + `MEDIA_MANAGE`）。

> 跨仓库联调文档：[`../node-manage/todo/Todo-RoutePermissionGovernance.md`](../../node-manage/todo/Todo-RoutePermissionGovernance.md)（Phase 2B 已完成落地与构建验证）。

---

## 八、分阶段实施计划与验收 Checklist

### Phase 1：核心底座重构 + 媒体私密域止血 + 运维高危接线（后端独立可发布，零前端破坏）

- [x] **1.1 扩展路由与主体类型**：更新 [`types/routeTypes.d.ts`](../types/routeTypes.d.ts)（新增 `ApiActor`、`ApiRouteDefaults`、`ApiConditionalPermission`、扩展 `ApiNeedAuthConfig`），并演进至 [`types/lifecycleTypes.d.ts`](../types/lifecycleTypes.d.ts)；更新 [`src/modules/account/constants/permissionConst.js`](../src/modules/account/constants/permissionConst.js) 新增 `OPS_SYSTEM_READ` / `OPS_SYSTEM_WRITE`（方案 A）。
- [x] **1.2 构建 `AuthEngine` 核心组件**：新增 [`src/api/core/authEngine.js`](../src/api/core/authEngine.js)（实现 `compileRouteAuth` 启动期预编译校验、`authenticateAndAuthorize` 运行期求值与 `req.actor` 注入、`resolveRequestActor` 通用解析），并将既有单测（`accountRbacAuth.test.js`、`accountLifecycleAndProfile.test.js`、`multipartUtil.test.js`）切换至核心组件。
- [x] **1.3 重构 `ApiServer` 生命周期与 `#http` 微内核底座**：
  - 历经五阶段生命周期重构（[`Todo-ApiServerLifecycle.md`](./Todo-ApiServerLifecycle.md)）与纯净微内核抽离（[`Todo-HttpKernelExtraction.md`](./Todo-HttpKernelExtraction.md)），彻底移除 `src/api/filters/`、`src/api/core/pipeline/`、`types/filterTypes.d.ts` 与 `api.filterDisabled`；
  - 现行 [`src/api/apiServer.js`](../src/api/apiServer.js) 基于 `#http`（`HttpKernel`）与 [`src/api/core/plugins/`](../src/api/core/plugins/)（`installNodeServerPlugins`）固定装配边缘守卫、`rbacAuthPlugin`、`routeHooksPlugin`、`envelopeCodecPlugin` 与 `wsUpgradePlugin`；
  - [`src/api/index.js`](../src/api/index.js) 仅扫描 `src/api/guards/` 下的业务扩展 Guard（当前为 [`awaitRssUpdatingGuard.js`](../src/api/guards/awaitRssUpdatingGuard.js)）；[`resource/application-dev.yaml`](../resource/application-dev.yaml) 使用 `api.ipBlocker.enable: false`。
- [x] **1.4 新增策略构造库**：创建 [`src/modules/account/utils/authPolicyUtil.js`](../src/modules/account/utils/authPolicyUtil.js)（`authPublic` / `authOptional` / `authService` / `authAuthenticated` / `authManage` / `authPermission` / `authAnyOf`）。
- [x] **1.5 修复媒体私密域越权（核心止血）**：
  - 更新 [`src/modules/media/supporter/mediaCheckSupporter.js`](../src/modules/media/supporter/mediaCheckSupporter.js)：`needAuthWhenInside` 绑定 `PERMISSION.MEDIA_INSIDE` + `optionalWhenSkipped: true`；`ensureVideoAccess` 改为面向 `req.actor` 断言 `MEDIA_INSIDE`；
  - 更新 [`src/api/routes/media/mediaDisplayApi.js`](../src/api/routes/media/mediaDisplayApi.js)：补齐 `authOptional()`、`conditionalPermissions`、`authAnyOf`（`/videos/checkPolicy`）与 `req.actor` 复用，清理 13 处冗余 `decodeAuthorization(req)`。
- [x] **1.6 运维高危模块首批接线**：更新 [`scheduleApi.js`](../src/api/routes/scheduleApi.js)（`OPS_SCHEDULE_READ/WRITE`）、[`arpApi.js`](../src/api/routes/arpApi.js)（`ARP_READ/WAKE/SHUTDOWN` + `/reloadServers` 挂 `OPS_SYSTEM_WRITE`）、[`storageSummaryApi.js`](../src/api/routes/summary/storageSummaryApi.js) 的 `/storage/doSummary`（`OPS_STORAGE_WRITE`）。
- [x] **1.7 核心底座与私密媒体单测**：新增 [`test/authEnginePipeline.test.js`](../test/authEnginePipeline.test.js) 验证 `ApiServer` 不可禁用保护（Fail-Closed + 真实 HTTP 请求）、`defaults` 继承、`authAnyOf` / `conditionalPermissions` / `authOptional`、普通用户访问私密媒体/视频详情返回 `403`、`media:inside` 持权放行，并通过既有 RBAC 与通知 SSE 全套单测回归。

### Phase 2A：存量已带 Token 后台全覆盖 + 个人端/工具域全量显式声明（后端独立可发布）

- [x] **2A.1 媒体后台模块接线**：改造 `authorManageApi`、`categoryManageApi`、`tagManageApi`、`playlistManageApi`（叠加 `inside` 条件 `MEDIA_INSIDE`）、`optionsManageApi`（`/updateOne`）、`storageManageApi`（6 个）、`videoManageApi`（5 个管理 + `/preCheck` & `/create` 双通道 `authAnyOf`）、`mediaTaskApi`（`/toggleAria2Task` + 3 个 `authService`）、`mediaBiliveApi`（8 个 + `webhook` 标 `authService`）。
- [x] **2A.2 番剧与 RSS 后台模块接线**：改造 `subjectApi`（12 个后台 + `/getSeasons` 标 `authPublic`）、`rssEpisodeApi`、`rssRegexApi`、`rssResultApi`、`rssSubtitleApi`（6 个）、`rssApi`（6 个）、`rssFontsApi`（3 个 + `/getFonts` 标 `authPublic`）、`rssTaskApi`（5 个后台 + `/taskInfo` 条件权限 + `/addTask` 保持 `ANIME` + `/notifyComplete` 标 `authService`）。
- [x] **2A.3 个人端与工具域显式声明**：为 `authApi`、`apiTokenApi`、`favoritesApi`、`animeApi`（4 个检索改 `authOptional()` 并清理 10 处 `decodeAuthorization`）、`animeImagesApi`、`magicBook/*`（`todoApi` 挂 `TODO_READ/WRITE`）、`sseEventApi`、`commonApi`、`downloadApi`、`clashApi`、`kuroApi` 全量补齐显式 `needAuth`。

### Phase 3：自动化防漏守门锁死与架构复核加固

- [x] **3.1 新增全站路由审计单测**：创建 [`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js)，强制校验 5 条不变量（禁止 `needAuth === undefined`、`MANAGE` 必带细粒度权限、权限码合法、`service` 必有防护、核心底座就绪且旧遗留目录已彻底清除），Phase 2B 待联调 18 条路由通过显式 `PHASE_2B_PENDING_ROUTES` 跟踪。
- [x] **3.2 全量校验**：通过 [`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js)、[`test/authEnginePipeline.test.js`](../test/authEnginePipeline.test.js)、[`test/apiServerLifecycle.test.js`](../test/apiServerLifecycle.test.js)、[`test/httpKernelIsolation.test.js`](../test/httpKernelIsolation.test.js)、[`test/accountRbacAuth.test.js`](../test/accountRbacAuth.test.js)、[`test/notificationSse.test.js`](../test/notificationSse.test.js) 等全部隔离单测套件（注：`test/magicBookSync.test.js` 属既有本地日志路径 `/home/maou/...` 权限环境依赖，与本次改动无关）。
- [x] **3.3 `anyOf` 防降级安全加固**：修复 [`src/api/core/authEngine.js`](../src/api/core/authEngine.js) 中 `anyOf(authManage(...), authService(...))` 在用户分支已识别身份或返回 `403` 后继续回落至 `service` 分支的绕过隐患，同时保持多用户分支 OR 策略正常匹配（已通过 [`test/authEnginePipeline.test.js`](../test/authEnginePipeline.test.js) 覆盖）。
- [x] **3.4 配置 Schema 注册对齐**：在 [`src/common/config/schemas/apiSchema.js`](../src/common/config/schemas/apiSchema.js) 注册 `api.authAuditMode` 并同步生成 [`docs/CONFIG_REFERENCE.md`](../docs/CONFIG_REFERENCE.md)（已通过 [`test/configRegistry.test.js`](../test/configRegistry.test.js) 校验）。
- [x] **3.5 `public` 路由零开销快路径**：在 [`src/api/core/plugins/rbacAuthPlugin.js`](../src/api/core/plugins/rbacAuthPlugin.js) 的 `compile()` 与 [`src/api/core/authEngine.js`](../src/api/core/authEngine.js) 中为 `mode: 'public'` 直接返回/注入 `ANONYMOUS_ACTOR`，跳过 `createAuthRequestContext` 克隆与 IP/Host 解析开销（已通过 [`test/authEnginePipeline.test.js`](../test/authEnginePipeline.test.js) 校验）。

### Phase 2B：跨仓库联调收口（方案 A 三档分级 + `node-manage` 联动后关闭白名单）

- [x] **2B.1 前端补齐认证头与未登录态隐藏**：
  - 在 `node-manage`（[`commonService.js`](../../node-manage/src/api/commonService.js)、[`animeService.js`](../../node-manage/src/api/animeService.js)、[`mediaService.js`](../../node-manage/src/api/mediaService.js)）为一档（`getStorageInfo` / `getMultiStorageStatus`）、三档（`getSupportedSshExecutors`、`getRssMatchers` / `getEpisodeMatchers` / `getSubtitleMatchers` / `rssFonts.getAll`、`policy/*`、`getAllOptions`、`biliveRecord` 6 个查询）及双通道（`preCheckVideo` / `createVideo` / `checkPolicy`）全量补齐 `generateAuthOptions(options)`；
  - [`AuthorManager.vue`](../../node-manage/src/components/media/AuthorManager.vue)：未登录时同步隐藏桌面端 `#actions` 中的 `Clean` 与 `Add Author` 按钮（与移动端 `#fabs` 对齐）；
  - [`useAside.js`](../../node-manage/src/composables/useAside.js)、[`routes.js`](../../node-manage/src/router/routes.js) 与 [`LiveRoomCard.vue`](../../node-manage/src/components/dashboard/LiveRoomCard.vue)：未登录时隐藏 `media/options`、`media/policy`、`bilive/*`（含 `stream-record`、`live-room`、`record-file` 及首页 `LiveRoomCard`）与 `/sshExecutor` 路由/菜单入口，并通过 `npm run build` 验证。
- [x] **2B.2 后端按方案 A 三档收口并清空 Pending 白名单**：
  - 一档（BOLA 预览）：[`storageManageApi.js`](../src/api/routes/media/manage/storageManageApi.js) 的 `/getInfo`、`/multiStatus` 设为 `authOptional({ clients: [NEED_AUTH_CLIENT.MANAGE] })` + 入口调用 `ensureVideoAccess(req, videoId, [NEED_AUTH_CLIENT.MANAGE])`（已补充单元测试覆盖普通/私密/跨端/无权/管理员 5 场景）；
  - 二档（内网只读概览）：`/summary/storage/getLatestDimensions` 显式声明 `authPublic()`；
  - 三档（强管控）：`/common/getSupportedSshExecutors` 挂 `OPS_SYSTEM_READ`，`rssApi/get*Matchers`、`rssSubtitleApi/getSubtitleMatchers`、`rssFontsApi/getAll` 全部归入各自模块 `defaults` 的 `authManage(PERMISSION.ANIME_MANAGE)`，`policyManageApi/*`、`optionsManageApi/getAllOptions`、`mediaBiliveApi` 剩余 6 个接口全部收紧为 `authManage(PERMISSION.MEDIA_MANAGE)` 并收拢至模块 `defaults`；
  - 移除 [`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js) 中的 `PHASE_2B_PENDING_ROUTES` 白名单，全站 230 条路由通过 `strict` 模式审计；将默认 `api.authAuditMode` 升级为 `'strict'`（[`authEngine.js`](../src/api/core/authEngine.js)、[`apiSchema.js`](../src/common/config/schemas/apiSchema.js)、[`docs/CONFIG_REFERENCE.md`](../docs/CONFIG_REFERENCE.md)），全套 38/38 单测通过。

### Phase 4：前端权限态体验优化

- [x] **4.1 `node-manage` 路由、菜单、Dashboard 卡片、私密主题与页内按钮按细分权限渲染**（已完成实施、`npm run build` 构建及浏览器联调实测）：详见 [`node-manage/todo/Todo-ManagePermissionUI.md`](../../node-manage/todo/Todo-ManagePermissionUI.md)。
- [x] **4.2 `node-media` 私密主题入口权限感知**（已完成实施、`npm run build` 构建及浏览器联调实测）：依据 `hasPermission('media:inside')` 控制 `Normal / R-18` 入口与 `?t=maple` URL 恢复，详见 [`node-media/todo/Todo-InsideThemePermission.md`](../../node-media/todo/Todo-InsideThemePermission.md)。

---

## 九、已确认的设计决策记录

1. **人机双通道接口策略**：`/media/manage/videos/preCheck`、`/media/manage/videos/create`、`/media/display/videos/checkPolicy` 仍有脚本调用，已按 `authAnyOf(authManage(PERMISSION.MEDIA_MANAGE), authService('media-ingest'))` 双通道落地。
2. **系统运维权限词表（方案 A）**：已在 `permissionConst.js` 新增 `OPS_SYSTEM_READ` / `OPS_SYSTEM_WRITE`（均 `patIssuable: false`），`/arp/reloadServers` 已挂 `OPS_SYSTEM_WRITE`，`/common/getSupportedSshExecutors` 待 Phase 2B 挂 `OPS_SYSTEM_READ`。
3. **`/anime/rss/task/addTask` 权限定位**：保持现有 `authAuthenticated([NEED_AUTH_CLIENT.ANIME])`。
4. **实施顺序**：已完成 **Phase 1 + Phase 2A + Phase 3**（后端完整闭环并自动化验证通过），后续统一跨仓联调 Phase 2B。
5. **Phase 2B 方案 A 分档与前端收敛（2026-12-10 ~ 2026-12-11 确认并实施）**：保留 `node-manage` 内网未登录预览普通内容体验，18 条剩留接口按一档（`storage/getInfo|multiStatus`：`authOptional({ clients: [MANAGE] }) + ensureVideoAccess`）、二档（`/summary/storage/getLatestDimensions`：`authPublic()`）、三档（`SSH` / `anime rss` 4 接口 / `policy` / `options` / `biliveRecord` 6 接口：`authManage(...)`）分档收口；`node-manage` 同步在未登录态隐藏 `AuthorManager` 的 `Clean` / `Add Author` 按钮以及 `media/options`、`media/policy`、`bilive/*`（含 `LiveRoomCard`）与 `sshExecutor` 路由/菜单。

---

## 十、待演进项（Future Evolution）

### 10.1 `AuthEngine` 原生接入 PAT（Personal Access Token）认证，收拢人机双通道与脚本调用（已实施）

> 详细专项设计与验证记录见 [`Todo-HttpPatAuth.md`](./Todo-HttpPatAuth.md)（已完成实现与 41 / 41 全量自动化测试，`preCheck / create / checkPolicy / addRule / removeRule` 已统一切换为 `authAnyOf(authManage(MEDIA_MANAGE), authPat(MEDIA_INGEST))` 并下线旧 `authService('media-ingest')`）。

- **当前现状**：
  - 项目已具备完善的 PAT 体系（[`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) 的 `mb_pat_*` 令牌签发/吊销/Scope 校验/`last_used_time` 与 `last_used_ip` 审计，以及权限词表的 `patIssuable` 标记），当前主要服务于 MCP 通道；
  - HTTP 侧的自动化入库与运维脚本（如 `/media/manage/videos/preCheck`、`/create`、`/media/display/videos/checkPolicy` 上的 `authAnyOf(authManage(MEDIA_MANAGE), authService('media-ingest'))`，以及内网脚本 `authService(...)`）仍依赖 `allowCIDR + needSecret` 粗粒度共享密钥，无法实现按脚本最小权限隔离、单令牌吊销与操作人归因。
- **目标演进方案**：
  1. **扩展主体模型**：将 `ApiActorType` 扩展为 `'anonymous' | 'user' | 'pat' | 'service'`（`ApiActor` 增加 `tokenId` / `tokenName` / `scopes` 等只读审计字段）；
  2. **统一 `resolveRequestActor(req)` 解析入口**：当 `Authorization: Bearer mb_pat_...` 命中 PAT 前缀时，调用 `apiTokenService.verifyApiToken()` 校验令牌有效性与所属用户启用态，并以 **`token.scopes ∩ user.effectivePermissions`** 计算本次请求的最终生效权限集合（天然受 `patIssuable: false` 约束，禁止 PAT 染指 `USER_MANAGE` / `OPS_SYSTEM_WRITE` / `MEDIA_INSIDE` 等高危或敏感权限）；
  3. **逐步收拢双通道策略**：待外部入库脚本与内部定时脚本切换为专用最小权限 PAT（例如仅签发 `media:manage` Scope 的独立令牌）后，逐步下线 `/media/manage/videos/preCheck` 等接口上的 `authService('media-ingest')` 兼容分支，最终实现**浏览器端（JWT）、MCP 端（PAT）、自动化脚本（PAT）三端统一走 RBAC + Scope 交集治理**。

### 10.2 通用一次性短效 Ticket（`POST /auth/ticket`）接入 `AuthEngine`（已实施）

- 已完成：面向浏览器原生无法携带 `Authorization` Header 的场景（大文件 `<a download>` 下载/导出、原生 `EventSource` / `WebSocket` 握手），已新增 `POST /auth/ticket`（30 秒 TTL、Redis `GETDEL` 用完即焚、绑定 `purpose / target / resourceId / ip`），并在 `AuthEngine`（`allowTicket: true` / `ticketResourceId`）与实时通道准入层统一核销、实时重算 RBAC；详细设计与验证记录见 [`Todo-RealtimeChannelAuth.md`](./Todo-RealtimeChannelAuth.md) 第 3.5 节与 Phase 5。
