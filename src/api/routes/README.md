# 路由权限配置编写指南 (`src/api/routes`)

本目录存放 `node-server` 的全部 HTTP 路由模块。系统在启动期通过 `rbacAuthPlugin`（`GUARD_ORDER.AUTH = -500`）预编译每条路由的 `needAuth` 策略，并在**请求体解码（`MessageConverter`）之前**完成身份认证与权限校验，被拒绝的请求不会读取 Body。

> 底层生命周期与微内核机制详见 [`src/core/http/README.md`](../../core/http/README.md)。

---

## 一、核心原则

1. **Default Deny（显式声明）**：每条有效路由（合并模块级 `defaults` 后）**必须显式声明 `needAuth`**，禁止留空（`undefined`）。公开接口也要写 `authPublic()`，机器回调要写 `authService(...)`。
2. **启动期 Fail-Fast**：`AuthEngine.compileRouteAuth()` 在启动期（默认 `api.authAuditMode: 'strict'`）自动校验所有权限码合法性（禁通配符 `'*'`）、所有在 `CLIENT_REQUIRED_PERMISSIONS` 中注册的特权客户端必带细粒度权限以及 `service` 通道必配防护，任一违规即直接阻断启动。
3. **两层鉴权分离**：
   - **路由层（`needAuth` — 防 BFLA 功能越权）**：判断来访者有没有资格调用该接口；
   - **业务层（`req.actor` — 防 BOLA 对象越权）**：查询到具体资源（如某条私密视频、某人的数据）后，基于 `req.actor` 断言归属权或细粒度权限，**不要再手写 `decodeAuthorization(req)`**。

---

## 二、快速选型表

全部策略构造器统一从 `#modules/account/utils/authPolicyUtil.js` 导入：

| 业务场景 | 推荐构造器 | 注入的 `req.actor.type` | 常见搭配 |
| :--- | :--- | :--- | :--- |
| 纯游客公开接口（登录、头像、公开列表） | `authPublic()` | `'anonymous'`（零开销快路径） | `needSecret` 或 `ignoreSecret: true` |
| 游客可访，但已登录时增强返回 / 业务层做对象级鉴权（BOLA） | `authOptional(extra?)` | `'user'` 或 `'anonymous'` | 业务层配合 `req.actor.assertCan(...)` |
| 内网脚本、下载器回调、第三方 Webhook | `authService(name?, extra?)` | `'service'` | **必须**搭配 `allowCIDR` / `needSecret` / `serviceCheck` 之一 |
| 个人访问令牌（PAT，`Bearer mbt_...`）脚本 / 开放 API | `authPat(permissions, extra?)` | `'pat'` | 必填非空且 `patIssuable: true` 权限点；携带 `Bearer mbt_` 自动豁免静态 `secret` |
| 已登录个人接口（按 `uid` 隔离本人数据） | `authAuthenticated(clients?, extra?)` | `'user'` | 限定客户端白名单（如 `[NEED_AUTH_CLIENT.MEDIA]`） |
| `node-manage` 管理后台接口 | `authManage(permissions, extra?)` | `'user'` | 强制 `client-manage` + 必填细粒度权限点 |
| 非后台客户端 / 多端共享且需细粒度权限的接口 | `authPermission(clients, permissions, extra?)` | `'user'` | 如 Magic Book Todo 读写接口 |
| 同一接口同时服务多种主体（如「后台管理员 OR PAT 脚本」） | `authAnyOf(...branches)` | 命中分支对应类型 | 用户/PAT 分支放前，`authService` 放后 |

---

## 三、模块级 `defaults` 继承写法（推荐）

使用 `defineRoutes` 时，可将同模块公共的 `allowCIDR`、`needSecret`、`needAuth` 抽取到 `defaults`；子路由仅需声明**差异或覆写项**：

```js
import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authAnyOf, authManage, authPublic, authService } from '#modules/account/utils/authPolicyUtil.js';

const { GET, POST } = apiMethodConst;
const needSecret = () => 'mAou5820.example';

export default defineRoutes({
    basePath: '/example',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authManage(PERMISSION.MEDIA_MANAGE)
    },

    // 1. 直接继承 defaults（allowCIDR + needSecret + authManage(MEDIA_MANAGE)）
    '/delete': {
        method: POST,
        callback: (req) => removeItem(req.body.id)
    },

    // 2. 覆写为双通道（后台管理员 OR 内网入库脚本）
    '/create': {
        method: POST,
        needAuth: authAnyOf(
            authManage(PERMISSION.MEDIA_MANAGE),
            authService('media-ingest')
        ),
        callback: (req) => createItem(req.body)
    },

    // 3. 覆写为纯公开接口并跳过签名与 CIDR 限制
    '/publicPing': {
        method: GET,
        allowCIDR: undefined,
        ignoreSecret: true, // 启动期自动裁剪 needSecretGuard，无需再写 needSecret: undefined
        needAuth: authPublic(),
        callback: () => 'pong'
    }
});
```

**合并规则要点**：
- 内核对每条以 `/` 开头的路由执行**浅合并** `{ ...defaults, ...rawConfig }`；
- 子路由覆写对象字段（如 `needAuth`）时为**整块替换**，不会与 `defaults.needAuth` 深合并；
- 需要取消从 `defaults` 继承的 `allowCIDR` 等字段时，显式写 `allowCIDR: undefined`；
- 需要跳过从 `defaults` 继承的 `needSecret` 时，写 `ignoreSecret: true` 即可（启动编译期会直接裁剪 `needSecretGuard`）。

---

## 四、各策略构造器详解与进阶用法

### 1. `authPublic()` — 纯公开接口
```js
needAuth: authPublic()
```
- 启动编译期走零开销快路径，直接挂载单例 `ANONYMOUS_ACTOR`，不解析 Token，也不克隆请求头。

### 2. `authOptional(extra?)` — 可选登录接口
```js
// 任意合法客户端登录态均可解析；未登录或凭据无效时回落为 ANONYMOUS_ACTOR
needAuth: authOptional()

// 仅认可特定客户端的登录态（其他客户端 Token 自动回落为匿名）
needAuth: authOptional({ clients: [NEED_AUTH_CLIENT.MANAGE] })
```
- **安全特性**：若携带了有效 Token 但该账号已被管理员禁用，仍会返回 `403` 拦截，不会静默降级为匿名。

### 3. `authService(serviceName?, extra?)` — 机器 / 脚本 / Webhook 通道
```js
// 方式 A：搭配路由级 allowCIDR / needSecret
defaults: {
    allowCIDR,
    needSecret,
    needAuth: authService('qbit-bridge')
}

// 方式 B：自带自定义凭据/签名校验（在 Stage 1 AuthEngine 阶段即拦截，失败返回 401）
needAuth: authService('webhook-client', {
    serviceCheck: ({ requestHeaders }) => requestHeaders['x-webhook-token'] === expectedToken
})
```
- **硬约束**：`authService` 必须至少搭配 `allowCIDR`、`needSecret`（且非 `ignoreSecret: true`）、`serviceCheck` 或 `preCheck` 之一，禁止无任何防护的裸接口声明为 `service`。

### 4. `authAuthenticated(clients?, extra?)` — 登录态个人接口
```js
// 任意合法已登录用户
needAuth: authAuthenticated()

// 仅允许指定客户端（推荐按端最小化授权）
needAuth: authAuthenticated([NEED_AUTH_CLIENT.ANIME])
```

### 5. `authManage(permissions, extra?)` — 管理后台接口
```js
// 单权限点（自动锁定 client-manage，并自动叠加 MANAGE_ACCESS 基线）
needAuth: authManage(PERMISSION.OPS_SCHEDULE_WRITE)

// 多权限点（AND 语义，须全部满足）
needAuth: authManage([PERMISSION.OPS_STORAGE_READ, PERMISSION.OPS_STORAGE_WRITE])

// 高危操作追加角色白名单限制（如仅限 admin 角色）
needAuth: authManage(PERMISSION.USER_MANAGE, {
    roles: [USER_ROLE.ADMIN]
})
```
- **硬约束**：凡 `mode === 'required'` 且 `clients` 包含 `CLIENT_REQUIRED_PERMISSIONS` 中特权客户端（如 `NEED_AUTH_CLIENT.MANAGE`）的路由，必须显式声明非空 `permissions` 或 `conditionalPermissions`；禁止传入 `PERMISSION.ALL ('*')`。

### 6. `authPermission(clients, permissions, extra?)` — 跨端 / 非后台细粒度权限
```js
needAuth: authPermission(MAGIC_BOOK_ALL_CLIENTS, PERMISSION.TODO_WRITE)
```

### 7. 条件追加权限 `conditionalPermissions` 与条件鉴权 `when`
- **`conditionalPermissions`**（已登录后，按请求头/参数/主体条件动态追加权限，缺失返回 `403`）：
  ```js
  // MEDIA 登录即可访问普通收藏；请求头带 inside=1 时追加校验 MEDIA_INSIDE
  needAuth: authAuthenticated([NEED_AUTH_CLIENT.MEDIA], {
      conditionalPermissions: [
          {
              when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1,
              permissions: [PERMISSION.MEDIA_INSIDE]
          }
      ]
  })
  ```
- **`when` + `optionalWhenSkipped`**（满足条件时强制认证，不满足时可选解析或匿名放行）：
  ```js
  // inside=1 时强制要求 MEDIA/MANAGE + MEDIA_INSIDE；否则自动尝试 optional 解析登录态（默认 optionalWhenSkipped: true）
  needAuth: {
      clients: [NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE],
      permissions: [PERMISSION.MEDIA_INSIDE],
      when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1,
      optionalWhenSkipped: true
  }
  ```

### 8. `authAnyOf(...branches)` — 正交 OR 组合策略
```js
needAuth: authAnyOf(
    authManage(PERMISSION.MEDIA_MANAGE),
    authService('media-ingest')
)
```
- 按声明顺序依次求值，任一分支通过即放行；
- **防降级保护**：若前置非 `service` 分支已识别出有效登录用户（或因账号禁用/权限不足抛出 `403`）但未通过校验，**引擎会跳过后续 `service` 分支并直接拒绝**，防止无权/禁用用户借 `service` 分支绕过 RBAC；
- **书写规范**：组合中包含 `authService` 时，**务必把用户分支写在前面、`authService` 写在最后**；多用户分支 OR 组合（如 `authAnyOf(authPermA, authPermB)`）不受防降级限制，分支 1 抛 `403` 后会继续尝试分支 2。

---

## 五、在 `callback` 中使用 `req.actor`（BOLA 对象级鉴权）

路由通过 `AuthEngine` 后，`req.actor` **保证存在且不可变**（`Object.freeze`）；用户态同时兼容挂载 `req.userInfo`。

```js
// 常用只读属性
req.actor.type            // 'anonymous' | 'user' | 'pat' | 'service'
req.actor.isAuthenticated // boolean (user / pat / service 为 true)
req.actor.isUser          // boolean
req.actor.isPat           // boolean
req.actor.isService       // boolean
req.actor.uid             // number | null (user 与 pat 均填充)
req.actor.uname           // string | null (user 与 pat 均填充)
req.actor.clientId        // string | null (仅 user 非空)
req.actor.deviceId        // string | null (仅 user 非空)
req.actor.tokenId         // string | null (仅 pat 非空)
req.actor.tokenName       // string | null (仅 pat 非空)
req.actor.tokenPrefix     // string | null (仅 pat 非空)
req.actor.serviceName     // string | null (仅 service 非空)
req.actor.roles           // ReadonlyArray<string> (pat 恒为空数组)
req.actor.permissions     // ReadonlyArray<string>（user 为展开权限，pat 为 scopes ∩ user.permissions 实时交集）

// 常用判断与断言方法（业务层 BOLA 推荐直接调用 assert*）
req.actor.can(PERMISSION.MEDIA_INSIDE)              // boolean (user / pat)
req.actor.hasRole(USER_ROLE.ADMIN)                  // boolean (仅 user，pat 恒 false)
req.actor.assertAuthenticated()                     // 非 user/pat 抛 401
req.actor.assertClient([NEED_AUTH_CLIENT.MEDIA])    // 客户端不符或 pat 抛 401
req.actor.assertCan(PERMISSION.MEDIA_INSIDE)        // 未认证抛 401，权限/Scope 不足抛 403
```

**典型 BOLA 写法**（先 `authOptional()` 放行，查出资源归属后再按对象属性断言）：
```js
'/getVideoDetail': {
    method: POST,
    needAuth: authOptional(),
    callback: async (req) => {
        const video = await getVideo(req.body.videoId);
        if (video.isPrivate) {
            req.actor.assertClient([NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE]);
            req.actor.assertCan(PERMISSION.MEDIA_INSIDE);
        }
        return video;
    }
}
```

---

## 六、一次性短效 Ticket（原生下载 / SSE / WebSocket）

针对浏览器原生发起、无法携带自定义 `Authorization` Header 的请求（`new EventSource`、`new WebSocket`、`<a download>` 原生下载/导出）：

1. 客户端先通过标准登录态调用 `POST /auth/ticket` 换取 30 秒有效、Redis `GETDEL` 一次即焚的随机票据：
   - 入参：`{ purpose: 'sse' | 'ws' | 'http-download', target: string, resourceId?: string }`；
   - `target` 对 `sse` / `ws` 为频道名（如 `'executor'`），对 `http-download` 为标准化 `routeKey`（如 `'get:/logs/export'`）或路由路径（如 `'/logs/export'`）；
2. 目标路由或频道需显式开启 `allowTicket: true`（默认关闭，普通 JSON 接口不接受 `?ticket=`）：

```js
// HTTP 原生下载路由示例
'/export': {
    method: GET,
    ignoreSecret: true, // <a download> 无法携带 secret 头
    ignoreReturn: true,
    needAuth: authManage(PERMISSION.OPS_SYSTEM_READ, {
        allowTicket: true,
        ticketResourceId: ({ requestQuery }) => requestQuery?.fileId // 可选：强绑定目标资源防越权
    }),
    callback: async (req, res) => {
        // req.actor 与 req.authTicket 均已实时通过 RBAC 校验并就绪
    }
}
```

> **注意**：`<video>` / `<audio>` 等需反复发送 `Range` 分片请求的媒体流不适用一次即焚 Ticket，应继续使用短效预签名 URL（如 MinIO Presigned URL）。

---

## 七、常用常量速查

### 客户端标识（`NEED_AUTH_CLIENT`，[`authorizationConst.js`](../../common/constants/authorizationConst.js)）

| 常量 | 值 | 说明 |
| :--- | :--- | :--- |
| `NEED_AUTH_CLIENT.MANAGE` | `'client-manage'` | 系统管理后台（自动要求 `MANAGE_ACCESS` 基线） |
| `NEED_AUTH_CLIENT.ACCOUNT` | `'client-account'` | 统一账号与安全中心 |
| `NEED_AUTH_CLIENT.ANIME` | `'client-anime'` | 番剧站 (Web) |
| `NEED_AUTH_CLIENT.MEDIA` | `'client-media'` | 媒体库 (Web) |
| `NEED_AUTH_CLIENT.MAGIC_BOOK` | `'magic-book-desktop'` | Magic Book 桌面端 |
| `MAGIC_BOOK_ALL_CLIENTS` | 数组 | 桌面端 + PWA + Android + VS Code 全端白名单 |

### 细粒度权限点（`PERMISSION`，[`permissionConst.js`](../../modules/account/constants/permissionConst.js)）

| 分组 | 权限码常量 | 权限值 | 蕴含 (`implies`) | 可签发 PAT |
| :--- | :--- | :--- | :--- | :---: |
| 个人待办 | `TODO_READ` / `TODO_WRITE` | `todo:read` / `todo:write` | `WRITE → READ` | 是 |
| 后台与账号 | `MANAGE_ACCESS` | `manage:access` | - | 否 |
| 后台与账号 | `USER_READ` / `USER_MANAGE` | `user:read` / `user:manage` | `MANAGE → READ → MANAGE_ACCESS` | 否 |
| 运维监控 | `OPS_SCHEDULE_READ` / `OPS_SCHEDULE_WRITE` | `ops:schedule:read` / `write` | `WRITE → READ` | 是 |
| 运维监控 | `OPS_NOTIFICATION_SYSTEM` / `MEDIA` / `ANIME` | `ops:notification:system` / `media` / `anime` | - | 否 |
| 运维监控 | `OPS_NOTIFICATION_READ` | `ops:notification:read` | 蕴含上述 3 项领域通知只读 | 是 |
| 运维监控 | `OPS_STORAGE_READ` / `OPS_STORAGE_WRITE` | `ops:storage:read` / `write` | `WRITE → READ` | 是 |
| 运维监控 | `OPS_SYSTEM_READ` / `OPS_SYSTEM_WRITE` | `ops:system:read` / `write` | `WRITE → READ → MANAGE_ACCESS` | 否 |
| 局域网设备 | `ARP_READ` / `ARP_WAKE` / `ARP_SHUTDOWN` | `arp:read` / `wake` / `shutdown` | `WAKE/SHUTDOWN → READ` | `READ`/`WAKE` 是，`SHUTDOWN` 否 |
| 内容管理 | `ANIME_MANAGE` | `anime:manage` | `MANAGE_ACCESS`, `OPS_NOTIFICATION_ANIME` | 否 |
| 内容管理 | `MEDIA_INGEST` | `media:ingest` | - | 是 |
| 内容管理 | `MEDIA_MANAGE` | `media:manage` | `MANAGE_ACCESS`, `OPS_NOTIFICATION_MEDIA`, `MEDIA_INGEST` | 否 |
| 内容管理 | `MEDIA_INSIDE` | `media:inside` | - | 否 |

> 新增权限点时，需在 [`permissionConst.js`](../../modules/account/constants/permissionConst.js) 同步补充 `PERMISSION` 枚举与 `PERMISSION_DEFINITIONS` 元数据。

---

## 八、单测与自动化审计守门

### 1. 在单元测试中读取合并后的路由配置
因路由属性可能定义在 `defaults` 中，单元测试断言 `needAuth` / `allowCIDR` / `needSecret` 时，请使用 `#http` 导出的 `resolveRouteConfig`（与内核 `HttpKernel.addRoutes` 100% 同源）：

```js
import { resolveRouteConfig } from '#http';
import apiTokenApi from '#api/routes/account/apiTokenApi.js';

const route = resolveRouteConfig(apiTokenApi, '/create');
assert.deepEqual(route.needAuth.clients, [NEED_AUTH_CLIENT.ACCOUNT]);
```

### 2. 提交前运行全站路由权限审计
新增或修改任何路由后，请运行审计单测校验 5 条硬性不变量：

```bash
node --test test/routeAuthAudit.test.js
```

审计单测会自动检查：
1. 禁止缺失显式 `needAuth` 声明（Default Deny）；
2. 凡包含 `MANAGE` 客户端的分支，必须声明非空细粒度 `permissions` 或 `conditionalPermissions`；
3. 所有权限码必须在 `ALL_PERMISSION_CODES` 中注册且禁止通配符 `'*'`；
4. 所有 `service` 分支必须具备 `allowCIDR`、`needSecret`（非 `ignoreSecret: true`）、`serviceCheck` 或 `preCheck` 之一；
5. 所有 `pat` 分支必须声明非空且 `patIssuable === true` 的权限点，禁止 `roles`；
6. 核心边缘守卫与 `#http` 转换器就绪。
