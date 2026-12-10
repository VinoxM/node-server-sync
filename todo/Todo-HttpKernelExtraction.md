# 可跨服务复用的纯 HTTP 微内核 (`HttpKernel`) 提纯设计 (`node-server`)

> 本文档在完成 [`Todo-ApiServerLifecycle.md`](./Todo-ApiServerLifecycle.md)（5 阶段显式生命周期 + 去除 `filter`）的基础上，进一步将 `ApiServer` 提纯为**零宿主耦合、零业务认知、可整目录独立复用到任意 Node.js 服务**的通用 HTTP 微内核（`src/core/http/`），并将 `node-server` 的专属能力（`AuthEngine`、边缘防护、统一响应信封、`Tracer`、WebSocket 升级）全部重构为可插拔宿主插件。
>
> 关联文档：[`Todo-ApiServerLifecycle.md`](./Todo-ApiServerLifecycle.md)、[`Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md)

---

## 一、背景与提纯铁律

### 1. 当前 `ApiServer` 尚存的 4 处宿主耦合

虽然 `ApiServer` 已完成 5 阶段分层，但仍绑定了 `node-server` 专属实现，无法直接给其他微服务复用：

| 耦合点 | 现状位置 | 导致无法复用的原因 |
| :--- | :--- | :--- |
| **1. 全局隐式环境** | `apiServer.js`、`converters/index.js` | 直接依赖 `globalThis.__env`、`__log`、`__isEmptyArray`、`__isNotBlank`、`__isError`、`GetterContextSubscribe` 与全局单例 `shutdownHook` |
| **2. 写死的出站编解码** | `apiServer.js` 底部 `resolve()` / `reject()` | 硬编码了 `{ code: 0, message, data }` 信封格式、SSE `Tracer.tryStreamMessage` 与 `[-2, -3, -404]` 文案映射 |
| **3. 写死的观测包装与 WS 承载** | `apiServer.js` 的 `#initApiServer()` / `#initWebSocket()` | 硬编码了 `Tracer.run`、访问日志前缀与 `#wsChannels` WebSocket 升级逻辑 |
| **4. 写死的鉴权与边缘守卫** | `routeCompiler.js`、`apiServer.js` | 内核直接依赖 `node-server` 的 `AuthEngine`（RBAC/SQLite）与 `CORE_EDGE_GUARDS`（`ipBlocker` / `tokenBucket` / `needSecret`），且 `routeCompiler` 硬编码了 `if (config.ignoreSecret)` |

### 2. 提纯铁律（自动化静态测试强约束）

`src/core/http/` 目录下所有文件必须严格满足以下 **两条零耦合铁律**（由架构边界单测强制校验）：
1. **零隐式全局依赖**：禁止出现任何 `__env`、`__log`、`__is*`、`__throwMessage`、`__join` 或 `globalThis.__*`；
2. **零宿主模块导入**：禁止 `import` 任何 `#api/*`、`#modules/*`、`#constants/*`、`#utils/*`、`#core/infra/*`、`#core/instance/*`、`#core/context/*`，**仅允许相对导入 `./*`、Node.js 内置模块与 `package.json` 第三方库（`express` / `cors` / `content-type` / `iconv-lite`）**。

满足这两条铁律后，未来有第 2 个服务需要复用时，只需把 `src/core/http/` 整目录抽为独立包（如 `@maou/http-kernel`）即可零修改发布。

---

## 二、纯 HTTP 微内核设计（`src/core/http/`）

### 2.1 目录结构

```text
src/core/http/                       # 纯净可复用微内核（零宿主依赖）
├── index.js                         # 统一出口：导出 HttpKernel、MessageConverterRegistry、默认编解码器与 define* 辅助函数
├── httpKernel.js                    # 核心服务器：插件装配 use()、路由编译、5 阶段原生 async 调度、start/stop 排水、getHttpServer()
├── routeCompiler.js                 # 通用路由编译器：调用每个 Guard 的 compile(route) 自动裁剪，零业务字段硬编码
├── messageConverters.js             # 可扩展 MIME 解码器注册表（defaultBodyLimit 支持数值或动态 getter 函数）
├── streamReader.js                  # 带体积上限保护的 HTTP 请求流读取器（零外部依赖）
├── multipartParser.js               # 迁移自 multipartUtil.js 的零依赖 RFC 5987 multipart/form-data 解析器
├── defaultCodecs.js                 # 内核默认 ResponseEncoder（裸 JSON）与 ExceptionResolver（安全兜底）
└── defineHelpers.js                 # defineRoutes / defineGuard / defineInterceptor / definePlugin
```

> 兼容处理：`src/common/utils/multipartUtil.js` 改为 `export { parseMultipart } from '#core/http/multipartParser.js'`，既有调用方与单测零破坏。

---

### 2.2 统一自裁剪 Guard 契约（将 `AuthEngine` 与 `needSecret` 彻底抽离内核）

通过给 `Guard` 契约引入可选的启动期 `compile(route)` 钩子，**所有需要启动期预编译/自裁剪的准入组件（包括 `AuthEngine`、`needSecretGuard`、`allowHostsGuard`）全部统一退化为标准 Guard**，内核彻底告别对 `AuthEngine` 和 `ignoreSecret` 的硬编码认知：

```ts
export type ApiGuardPhase = 'edge' | 'auth' | 'guard';

export type ApiGuardFn = (req: ApiRequest, res: ApiResponse, route: CompiledRoute) => void | Promise<void>;

export interface ApiGuardModule {
  /** 守卫标识名 */
  name?: string;
  /** 通用准入阶段槽位：固定按 edge -> auth -> guard 顺序执行（默认 'guard'） */
  phase?: ApiGuardPhase;
  /** 同阶段内的执行顺序，数值越小越先执行 */
  order?: number;
  /** 可选：运行期动态热开关（返回 false 时跳过） */
  enabled?: () => boolean;
  /**
   * 可选：启动期按单条路由静态编译与自裁剪！
   * - 返回 ApiGuardFn：为该路由生成预编译闭包（捕获编译结果，运行期零反射）
   * - 返回 null / false：表示该路由无需本守卫（启动期自动从该路由执行链裁剪）
   * - 抛出异常：fail-fast 阻断启动（如权限码非法、Default Deny 漏配）
   */
  compile?: (route: RouteDescriptor) => ApiGuardFn | null | false;
  /** 无需编译期裁剪时直接提供 check 即可 */
  check?: ApiGuardFn;
}
```

**内核 `routeCompiler.js` 变得极其纯粹**：
- 将全部已注册 Guard 按 `phase`（`edge: 0` < `auth: 1` < `guard: 2`）+ `order` 排好序；
- 对每条路由依次执行：
  - 若提供 `compile(route)`：调用 `const fn = guard.compile(route)`，返回函数则包上 `enabled()`（如有）纳入 `route.guards`，返回 `null / false` 则直接裁剪跳过；
  - 否则直接将 `guard.check` 包上 `enabled()`（如有）纳入 `route.guards`；
- 内核不再有任何 `preAuthGuards` / `authEngine` / `postAuthGuards` 的业务割裂，统一为一条在启动期严格按 `edge → auth → guard` 排好且自动裁剪完毕的 **`route.guards`**！

---

### 2.3 三大出站/包装/插件契约

#### 1. `ResponseEncoder` 与 `ExceptionResolver`（对称于入站 `MessageConverter`）
```ts
export interface ResponseContext {
  readonly req: ApiRequest;
  readonly res: ApiResponse;
  readonly route?: CompiledRoute;
  readonly logger: HttpKernelLogger;
}

export interface ResponseEncoder {
  encode: (result: any, ctx: ResponseContext) => void | Promise<void>;
}

export interface ExceptionResolver {
  resolve: (error: any, ctx: ResponseContext) => void | Promise<void>;
}
```
- **内核默认实现（`defaultCodecs.js`）**：
  - `defaultResponseEncoder`：未结束响应时若 `result !== undefined` 发送 `res.json(result)`，否则 `res.status(204).end()`；
  - `defaultExceptionResolver`：优先取 `error.status`（默认 500），脱敏返回 `{ code, message }`（绝不透传未知运行时 `Error.message`）并记入 `logger.error`。

#### 2. `RequestContextWrapper`（解耦 `Tracer` 与访问日志）
```ts
/** 最外层请求包裹钩子：用于挂载 AsyncLocalStorage / Tracer / OpenTelemetry / 访问日志 */
export type RequestContextWrapper = (
  req: ApiRequest,
  res: ApiResponse,
  route: CompiledRoute,
  next: () => Promise<void>
) => void | Promise<void>;
```
- 支持注册多个 wrapper（洋葱嵌套包裹 `executeRoute`），内核本身零 `Tracer` 依赖。

#### 3. 标准 `HttpKernelPlugin`（组合能力的一等公民）
```ts
export type HttpKernelPlugin = (kernel: HttpKernel) => void | Promise<void>;
```
- 通过 `kernel.use(plugin)` 可一次性打包注册一组 Guards、MessageConverters、Interceptors、RequestContextWrapper、ResponseEncoder/ExceptionResolver 或 `onHttpServerCreated(httpServer)` 钩子（如 WebSocket 适配器）。

---

### 2.4 `HttpKernel` 核心 API 与请求生命周期

```js
export class HttpKernel {
    constructor(options = {}) {
        // 显式注入：port, cors, logger (默认 console), defaultBodyLimit (数值或 () => number),
        // messageConverters, responseEncoder, exceptionResolver
    }
    use(plugin)                          // 挂载插件（同步函数）
    addGuard(guard) / addGuards(list)    // 注册自裁剪准入守卫（edge / auth / guard）
    addInterceptor(it) / addInterceptors // 注册环绕拦截器（preHandle / postHandle / afterCompletion）
    registerMessageConverter(mime, fn)   // 扩展入站 MIME 解码器
    wrapRequest(wrapper)                 // 注册最外层请求上下文包装器（如 Tracer / 访问日志）
    setResponseEncoder(encoder)          // 替换出站响应编码器
    setExceptionResolver(resolver)       // 替换全局异常解析器
    onHttpServerCreated(hook)            // 注册底层原生 http.Server 创建后的挂载钩子（如 WS Upgrade）
    addRoutes(routeModule)               // 注册路由模块（支持 basePath + defaults 浅合并）
    getHttpServer()                      // 获取底层原生 http.Server 实例
    getListeningAddress()                // 获取实际监听地址（支持 port: 0 测试）
    getRouteMappings()                   // 获取已注册路由快照
    getCompiledRoutes()                  // 获取启动期编译后的路由计划快照
    ready() / draining()                 // 运行与停机排水状态查询
    async start()                        // 编译路由、创建 http.Server、触发 onHttpServerCreated、监听端口
    async stop({ graceMs = 3000 } = {})  // 停机排水（503 拒新请求 + 等待存量连接关闭）
}
```

**内核始终基于 `http.createServer(this.#app)` 启动**，使得 HTTP 监听与 WebSocket 升级彻底解耦，内核本身零 `ws` 依赖。

**内核执行单次路由的 4 阶段主干**：
```text
wrapRequest(req, res, route, async () => {
    Stage 1: for (const guard of route.guards) await guard(req, res, route)          // edge -> auth -> guard（零 Body 读取）
    Stage 2: if (route.needsBodyDecoding) await messageConverters.decode(req, config) // 入站 MIME 解码
    Stage 3: preCheck -> preHandle -> interceptors.preHandle                          // 业务校验与前置环绕
    Stage 4: result = await callback(req, res) -> interceptors.postHandle(逆序)        // 业务执行与后置加工
             -> responseEncoder.encode(result) / catch -> exceptionResolver.resolve(err)
             -> finally: interceptors.afterCompletion(逆序，异常隔离)
})
```

---

## 三、`node-server` 宿主装配层设计（`src/api/`）

将 `node-server` 的专属能力拆成 **4 个职责单一的插件 + 1 个独立 WS 适配器 + 1 个防漏装工厂**：

```text
src/api/
├── index.js                         # 服务启动入口：调用 createNodeServerApp()、加载 guards/routes/mcp/ws、挂载 shutdownHook
├── createNodeServerApp.js           # node-server 专属预装配工厂（默认必装全部安全/编解码/观测插件，保证 Fail-Closed）
├── apiServer.js                     # 薄兼容外观（向后兼容导出 apiServer 单例与兼容构造的 ApiServer，避免破坏既有入口）
├── core/
│   ├── authEngine.js                # node-server RBAC AuthEngine（保持不变）
│   └── guards/                      # node-server 专属 5 个边缘守卫（全部改为 defineGuard 自裁剪写法）
│       ├── index.js
│       ├── apiDisabledGuard.js
│       ├── allowHostsGuard.js
│       ├── ipDisabledGuard.js
│       ├── tokenBucketGuard.js
│       └── needSecretGuard.js       # 使用 compile(): ignoreSecret === true 时返回 null 自动裁剪！
├── plugins/
│   ├── traceAndAccessPlugin.js      # 包装 Tracer.run({ traceId, response }) + [Request Access] 日志
│   ├── envelopeCodecPlugin.js       # { code, message, data } 信封编码 + SSE done/心跳清理 + [-2,-3,-404] 脱敏异常解析
│   ├── edgeGuardsPlugin.js          # 一键挂载 node-server 边缘防护守卫组
│   ├── rbacAuthPlugin.js            # 将 AuthEngine 封装为 phase: 'auth' 的标准自裁剪 Guard
│   └── wsUpgradePlugin.js           # 通过 kernel.onHttpServerCreated(httpServer) 挂载 WebSocket upgrade 频道分发
├── guards/
│   └── awaitRssUpdatingGuard.js     # 业务 Guard（phase: 'guard'，自带 enabled() 热开关）
└── routes/                          # 全站 37 个路由模块（零改动）
```

### 防 Fail-Open 兜底机制

- `HttpKernel` 本身是纯粹的可复用底座，不包含 `node-server` 的 RBAC 鉴权；
- `node-server` 生产启动与业务测试统一通过 `createNodeServerApp(options)` 创建，**默认必装 `edgeGuardsPlugin` + `rbacAuthPlugin` + `envelopeCodecPlugin` + `traceAndAccessPlugin`**，确保 `node-server` 侧永远保持 Fail-Closed，绝不会因漏装插件而裸奔。

---

## 四、其他服务复用示例

未来新建任意 Node.js 服务时，直接复用 `src/core/http/`（或独立发布的 `@maou/http-kernel`）：

```js
import { HttpKernel, defineGuard, defineRoutes } from '@maou/http-kernel';

const apiKeyGuard = defineGuard({
    name: 'apiKey',
    phase: 'auth',
    compile: ({ config }) => {
        if (config.public) return null; // 公开路由自动裁剪
        return (req) => {
            if (req.headers['x-api-key'] !== process.env.API_KEY) {
                throw { status: 401, code: -401, msg: 'Unauthorized' };
            }
        };
    }
});

const app = new HttpKernel({ port: 3000, cors: true, logger: console });
app.addGuard(apiKeyGuard)
   .registerMessageConverter('application/xml', myXmlParser)
   .addRoutes(defineRoutes({
       basePath: '/v1',
       '/health': { method: 'get', public: true, callback: () => ({ ok: true }) },
       '/echo': { method: 'post', callback: (req) => req.body }
   }));

await app.start();
```

---

## 五、实施与验收 Checklist

- [x] **1. 构建纯净微内核 `src/core/http/`**：
  - 迁移零依赖 [`multipartParser.js`](../src/core/http/multipartParser.js)（并在 [`src/common/utils/multipartUtil.js`](../src/common/utils/multipartUtil.js) 保留 re-export 兼容）；
  - 创建 [`streamReader.js`](../src/core/http/streamReader.js)、[`messageConverters.js`](../src/core/http/messageConverters.js)（`defaultBodyLimit` 改为构造注入，支持动态 getter 函数）、[`defaultCodecs.js`](../src/core/http/defaultCodecs.js)、[`defineHelpers.js`](../src/core/http/defineHelpers.js)、[`routeCompiler.js`](../src/core/http/routeCompiler.js)（支持 `guard.compile(route)` 自裁剪）、[`httpKernel.js`](../src/core/http/httpKernel.js)、[`index.js`](../src/core/http/index.js)；
  - 同步更新 [`types/lifecycleTypes.d.ts`](../types/lifecycleTypes.d.ts) 与 [`src/common/utils/defineUtil.js`](../src/common/utils/defineUtil.js)（透传 `defineRoutes` / `defineGuard` / `defineInterceptor` / `definePlugin`）。
- [x] **2. 重构 `node-server` 宿主插件层 `src/api/core/plugins/`**：
  - 升级 [`src/api/core/guards/index.js`](../src/api/core/guards/index.js) 为标准 `defineGuard` 模块（`needSecret` 实现 `compile()` 自裁剪 `ignoreSecret: true`）；
  - 更新 [`src/api/guards/awaitRssUpdatingGuard.js`](../src/api/guards/awaitRssUpdatingGuard.js)；
  - 创建 [`traceAndAccessPlugin.js`](../src/api/core/plugins/traceAndAccessPlugin.js)、[`envelopeCodecPlugin.js`](../src/api/core/plugins/envelopeCodecPlugin.js)、[`edgeGuardsPlugin.js`](../src/api/core/plugins/edgeGuardsPlugin.js)、[`rbacAuthPlugin.js`](../src/api/core/plugins/rbacAuthPlugin.js)、[`routeHooksPlugin.js`](../src/api/core/plugins/routeHooksPlugin.js)（将 `preCheck` / `preHandle` 抽离为 `Interceptor.compile()` 自裁剪插件）、[`wsUpgradePlugin.js`](../src/api/core/plugins/wsUpgradePlugin.js)；
  - 创建 [`src/api/core/plugins/index.js`](../src/api/core/plugins/index.js) 导出 `installNodeServerPlugins()` 作为宿主插件装配单一真相源，并将 [`src/api/apiServer.js`](../src/api/apiServer.js) 与 [`src/api/index.js`](../src/api/index.js) 瘦身为基于 `HttpKernel` + 宿主插件的极简入口（停机排水 `shutdownHook` 移回 `src/api/index.js` 外部显式挂载）。
- [x] **3. 清理旧文件与目录**：
  - 物理移除已被 `src/core/http/` 取代的 `src/api/core/converters/` 与 `src/api/core/lifecycle/`。
- [x] **4. 新增架构边界守门单测与跨服务复用单测（[`test/httpKernelIsolation.test.js`](../test/httpKernelIsolation.test.js)）**：
  - 静态隔离铁律测试通过（`src/core/http/` 0 宿主全局依赖、0 宿主模块导入）；
  - 裸 Node 无 `globalThis.__*` 独立启动测试通过（自裁剪 Auth Guard、默认裸 JSON / 脱敏错误、`RequestContextWrapper`、`onHttpServerCreated` 均验证通过）。
- [x] **5. 全量回归验证与文档回填**：
  - 同步更新 [`test/multipartUtil.test.js`](../test/multipartUtil.test.js)、[`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js)、[`test/apiServerLifecycle.test.js`](../test/apiServerLifecycle.test.js)；
  - 运行 `node --check` 与 24 个核心自动化单测（含 Isolation / Lifecycle / Auth Audit / RBAC / ConfigRegistry / MCP / SSE）100% 通过。
