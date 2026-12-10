# `ApiServer` 请求生命周期分层架构重构设计 (`node-server`)

> 本文档在完成 [`Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md)（内建 `AuthEngine` + 全站路由权限治理）的基础上，进一步将 `ApiServer` 的请求处理模型从**“扁平 Filter 回调管线（`AsyncExecutor` + 魔数 `order` + `api.filterDisabled` 黑名单）”**彻底升级为**“显式 5 阶段生命周期 + 3 类正交原语（Guard / MessageConverter / HandlerInterceptor）”**，并**全面去除历史 `filter` 概念**。
>
> 架构吸收 **Fastify（命名生命周期钩子 + 按路由编译裁剪）**、**Spring MVC（可扩展 `HttpMessageConverter` + `HandlerInterceptor` 三段式环绕）** 与 **NestJS（按职责拆分原语）** 的精华，并与 **Express 5** 底层能力清晰分工。
>
> 关联文档：[`Todo-RoutePermissionGovernance.md`](./Todo-RoutePermissionGovernance.md)

---

## 一、背景与架构动因

### 1. 当前管线残余的 5 个结构性问题

1. **三类不同职责的组件混在同一个扁平数组里**：
   - **准入守卫**（`apiDisabled` / `allowHosts` / `ipDisabled` / `tokenBucket` / `needSecret` / `AuthEngine` / `awaitRssUpdating`）：只看 URL / IP / Headers / Query / `req.actor`，**无需读取 Body**；
   - **协议消息解码**（`contentType` + `requestBody`）：属于一体两面的报文解包基础设施；
   - **业务预处理与拦截**（`preCheck` / `preHandle`）：依赖已解码的 `req.body` / `req.files`，必须位于解码之后。
2. **历史顺序错位**：原 `contentType`（`-90`）排在 `needSecret`（`-80`）和 `AuthEngine`（`-79`）之前，导致未认证请求还没过鉴权就被先校验 `Content-Type`，既割裂了与 `requestBody`（`-60`）的关系，又向未认证调用方暴露了接口期望的报文类型。
3. **仍在用 `AsyncExecutor` 四参回调（`resolve / reject / complete / ctx`）**：每次请求都 `new AsyncExecutor()` 分配队列与闭包，既无法用原生 `async/await` + `throw` 简洁表达，也无法支持 `postHandle`（加工返回结果）与 `afterCompletion`（无论成功失败统一收尾）的环绕能力。
4. **缺少按路由静态裁剪编译**：`GET /anime/images/*` 这类无请求体、免 Secret 的路由，每次请求仍在空跑 `contentType`、`needSecret`、`requestBody`、`preCheck`、`preHandle`。
5. **`api.filterDisabled` 文件名黑名单属于过时反模式**：
   - 强耦合文件名，重命名或迁移后配置静默失效、无法通过配置中心 Schema 校验；
   - 仅在启动扫描时读取一次，不支持运行期热切换；
   - 如今 `src/api/filters/` 下仅剩 1 个业务扩展且自带 `rss.awaitRssUpdating` 热更新规则，组件由自身业务配置（如 `api.ipBlocker.enable`、`api.tokenBucket.config.enable`、`rss.awaitRssUpdating`）与可选 `enabled()` 钩子控制启停，领域更内聚、安全边界更清晰。

### 2. Express 5 与 `ApiServer` 的职责边界

Express 5（`^5.1.0`）本质是极简的**路由匹配器 + 线性中间件栈**，本身不提供命名生命周期钩子、`MessageConverter` 注册表或返回值环绕拦截。因此：
- **Express 5**：负责底层 HTTP 连接、CORS、路由路径/正则匹配、URL/Query/Params 解析与 404 兜底；
- **`ApiServer`**：作为轻量级**声明式生命周期编译器与原生 `async` 执行器**，在每个匹配的路由入口内，于 `Tracer.run(...)`（`AsyncLocalStorage`）上下文中依次执行编译好的 5 个生命周期阶段——既保证全链路 `traceId` 永不丢失，又原生支持 `HandlerInterceptor` 的 `preHandle → callback → postHandle → afterCompletion` 三段式环绕。

---

## 二、目标架构：5 阶段显式生命周期模型（彻底去除 `filter`）

```mermaid
flowchart TD
    Req["HTTP Request (Express 已解析 Method / Path / Headers / Query / Params)"] --> Drain["停机排水检查 (draining -> 503)"]
    Drain --> Trace["Tracer.run (AsyncLocalStorage 全链路上下文)"]
    Trace --> S1["Stage 1: Admission Guards (准入与鉴权 —— 零 Body 读取)"]
    S1 --> S1a["1.1 Edge Guards: apiDisabled -> allowHosts/CIDR -> ipBlocker -> tokenBucket"]
    S1a --> S1b["1.2 Credentials & Auth: needSecret -> [Custom Guards: beforeAuth] -> AuthEngine (注入 req.actor)"]
    S1b --> S1c["1.3 Post-Auth Guards: [Custom Guards: afterAuth] (如 awaitRssUpdatingGuard)"]
    S1c --> S2["Stage 2: MessageConverter (协议消息解码 —— 仅 POST/PUT/ALL 按需执行)"]
    S2 --> S2a["acceptType 校验 -> bodyLimit 流式读取 -> MIME Converter -> 注入 req.body / req.files"]
    S2a --> S3["Stage 3: Validation & HandlerInterceptor.preHandle (req.actor 与 req.body 均就绪)"]
    S3 --> S3a["route.preCheck -> route.preHandle -> [Interceptor.preHandle]"]
    S3a --> S4["Stage 4: Route Handler\nresult = await callback(req, res)"]
    S4 --> S5["Stage 5: Response & Completion"]
    S5 --> S5a["[Interceptor.postHandle] -> resolve(result) / reject(err) -> finally: [Interceptor.afterCompletion]"]
```

### 三类正交原语与“自定开关”原则

| 原语类型 | 执行时机 | 唯一职责 | 启停控制原则（替代 `filterDisabled`） |
| :--- | :--- | :--- | :--- |
| **Guard（准入守卫）** | Stage 1（Body 解析前） | 凭 URL / IP / Headers / `req.actor` 决定放行或拒绝 | 由组件自身业务配置（支持 `GetterContextSubscribe` 热更新）或可选 `enabled?: () => boolean` 钩子控制 |
| **MessageConverter（消息转换器）** | Stage 2（准入通过后、仅含 Body 方法） | 将特定 `Content-Type` 的字节流解码为 `req.body` / `req.files` | 内建 `json / form / text / multipart`；支持 `apiServer.registerMessageConverter(mime, fn)` 扩展 |
| **HandlerInterceptor（处理器拦截器）** | Stage 3 & Stage 5（环绕 Handler） | 依赖 `req.actor + req.body` 的横切逻辑：审计、耗时指标、响应加工、收尾清理 | 由拦截器自身 `enabled?: () => boolean` / `match(route, req)` 控制 |

---

## 三、核心组件详细设计与目录规划

### 3.1 目录结构（全新无 `filter` 结构）

```text
src/api/
├── index.js                              # 启动装配：初始化 ApiServer、加载 src/api/guards、routes、mcp、sockets
├── apiServer.js                          # 5 阶段生命周期编译器与原生 async 执行器
├── core/
│   ├── authEngine.js                     # 内建必装鉴权引擎（既有，保持不变）
│   ├── guards/                           # Stage 1 内建必需准入守卫（原生 async，抛错即拒）
│   │   ├── index.js
│   │   ├── apiDisabledGuard.js
│   │   ├── allowHostsGuard.js
│   │   ├── ipDisabledGuard.js
│   │   ├── tokenBucketGuard.js
│   │   └── needSecretGuard.js
│   ├── converters/                       # Stage 2 可扩展协议消息转换器（合并原 contentType + requestBody）
│   │   ├── index.js                      # MessageConverterRegistry + 默认实例（内置 json/form/text/multipart）
│   │   └── streamReader.js               # 带 bodyLimit 保护的 HTTP 请求流读取器
│   └── lifecycle/
│       └── routeCompiler.js              # 启动期按单条路由配置编译最小执行链
├── guards/                               # 可插拔业务扩展 Guard 目录（替代原 src/api/filters/）
│   └── awaitRssUpdatingGuard.js          # 迁移自 awaitRssUpdatingFilter.js（原生 async，受 rss.awaitRssUpdating 热控）
├── routes/                               # 全站 37 个路由模块（零改动）
├── mcp/
├── sse/
└── sockets/

types/
├── lifecycleTypes.d.ts                   # 新增：Guard / MessageConverter / HandlerInterceptor / CompiledRoute 类型定义
├── routeTypes.d.ts                       # 保持既有路由与 ApiActor 类型定义
└── socketTypes.d.ts                      # 更新 ServerStartOptions（去除 apiFilters，改用 guards / interceptors）
```

---

### 3.2 Stage 1：Admission Guards（纯原生 `async` 准入守卫）

在 `types/lifecycleTypes.d.ts` 中定义统一守卫契约：

```ts
export type ApiGuardStage = 'beforeAuth' | 'afterAuth';

export type ApiGuardFn = (req: ApiRequest, res: ApiResponse, route: CompiledRoute) => void | Promise<void>;

export interface ApiGuardModule {
  /** 守卫标识名（可选，缺省取文件名） */
  name?: string;
  /** 挂载阶段（默认 'afterAuth'，无法绕过核心边缘防护） */
  stage?: ApiGuardStage;
  /** 同阶段内执行顺序，数值越小越先执行 */
  order?: number;
  /** 组件自定动态启用开关（可选，返回 false 时本请求跳过；天然支持配置热更新） */
  enabled?: () => boolean;
  /** 核心准入校验函数：正常返回即放行，抛出异常即中断并交给统一错误处理 */
  check: ApiGuardFn;
}
```

**内建 5 个基础守卫**（位于 `src/api/core/guards/`，固定编排）：
1. `apiDisabledGuard(req)`：命中动态配置 `api.apiDisabled` 正则 → 抛 `{ code: -404, status: 404 }`；
2. `allowHostsGuard(req, res, route)`：校验路由与全局 `api.allowHosts`（Host / CIDR）→ 不匹配抛 `403`；
3. `ipDisabledGuard(req)`：由 `api.ipBlocker.enable`（`ipBlocker.ready()`）自控，命中封禁 IP 销毁连接并抛 `403`；
4. `tokenBucketGuard(req)`：由 `api.tokenBucket.config.enable`（`tokenBucket.ready()`）自控，限流触发抛 `429`；
5. `needSecretGuard(req, res, route)`：**启动期若 `config.ignoreSecret === true` 直接裁剪不挂载**；否则校验请求头 `secret`。

**业务扩展 Guard 示例**（`src/api/guards/awaitRssUpdatingGuard.js`）：
```js
import { GetterContextSubscribe } from '#core/context/subscribe.js';
import { isRssUpdating } from '#modules/anime/service/rss/rssScheduleService.js';
import { defineGuard } from '#utils/defineUtil.js';

const rssUpdatingApiRegex = new GetterContextSubscribe(
    'RssUpdatingApi',
    () => __env.get('rss.awaitRssUpdating', []).map((r) => new RegExp(r))
);

export default defineGuard({
    name: 'awaitRssUpdating',
    stage: 'afterAuth',
    order: 0,
    enabled: () => rssUpdatingApiRegex.getValue().length > 0,
    check: (req) => {
        if (isRssUpdating() && rssUpdatingApiRegex.getValue().some((r) => r.test(req.path))) {
            throw { code: -5, msg: 'Rss is updating.' };
        }
    }
});
```

---

### 3.3 Stage 2：`MessageConverterRegistry`（可扩展协议消息解码器）

合并原 `contentTypeStage` 与 `requestBodyStage`，位于 `src/api/core/converters/`：

```ts
export interface MessageConverterContext {
  readonly req: ApiRequest;
  readonly charset: string | undefined;
  readonly contentType: { type: string; parameters: Record<string, string> };
  readonly config: ApiRouteConfig;
}

export interface MessageConverterResult {
  body?: any;
  files?: Array<any>;
}

export type MessageConverterFn = (
  buffer: Buffer,
  ctx: MessageConverterContext
) => MessageConverterResult | any | Promise<MessageConverterResult | any>;
```

**核心流程（`registry.decode(req, config)`）**：
1. **方法判定**：仅在 `req.method === 'POST' || req.method === 'PUT'` 时执行（`GET` / `DELETE` 启动期已裁剪）；
2. **`Content-Type` 解析与 `acceptType` 强校验**：
   - 无 `content-type` 头、解析异常、或不匹配 `config.acceptType || 'application/json'`（支持单字符串或数组）→ 抛 `{ code: -5, msg: 'Unsupported Content Type.' }`；
3. **查找已注册转换器**：未注册该 MIME 类型 → 抛 `{ code: -5, msg: 'Unsupported ContentType.', status: 415 }`；
4. **流式读取与体积上限保护（`readRequestBuffer(req, maxLimit)`）**：
   - 体积上限取 `config?.bodyLimit ?? requestBodyLimit.getValue() ?? 5MB`；
   - 超限立即 `req.destroy()` 并抛 `{ code: -7, msg: 'Payload Too Large', status: 413 }`；
   - 流异常抛 `{ code: -8, msg: 'Stream Error', error }`；
5. **解码挂载**：
   - 内建 4 个默认转换器：`application/json`（`iconv-lite` + `JSON.parse`）、`application/x-www-form-urlencoded`、`text/plain`、`multipart/form-data`（校验 `boundary` + `parseMultipart`，回填 `req.body` 与 `req.files`）；
   - 开放 `apiServer.registerMessageConverter(mimeType, converter)` 支持业务或插件扩展新报文类型。

---

### 3.4 Stage 3 & 5：Validation 与 `HandlerInterceptor`（环绕拦截层）

```ts
export interface ApiHandlerInterceptor {
  name?: string;
  order?: number;
  /** 动态启用开关（可选，返回 false 跳过） */
  enabled?: () => boolean;
  /** 路由匹配断言（可选，缺省匹配全部路由） */
  match?: (route: CompiledRoute, req: ApiRequest) => boolean;
  /** 位于 MessageConverter + preCheck + preHandle 之后、Handler 之前 */
  preHandle?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute) => void | Promise<void>;
  /** 位于 Handler 成功返回之后、resolve() 之前；返回非 undefined 值时替换响应数据 */
  postHandle?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute, result: any) => any | Promise<any>;
  /** 无论成功或异常均在响应结束阶段逆序执行（异常隔离记录日志，不覆盖主错误） */
  afterCompletion?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute, error: any) => void | Promise<void>;
}
```

**Stage 3 执行顺序**（此时 `req.actor` 与 `req.body / req.files` 均已就绪）：
1. 路由内联校验：`if (route.hasPreCheck) await config.preCheck(req)`（保持先验必填再解密，兼容 `/auth/login`、`/auth/resetPassword` 等路由）；
2. 路由内联预处理：`if (route.hasPreHandle) await config.preHandle(req)`；
3. 匹配的 `HandlerInterceptor.preHandle` 按 `order` 正序执行，记录 `enteredInterceptors`；
4. Stage 4 执行 `let result = await config.callback(req, res)`；
5. Stage 5：`enteredInterceptors` 逆序执行 `postHandle` → `resolve(result)` / `reject(err)` → `finally` 中 `enteredInterceptors` 逆序执行 `afterCompletion(error)`。

---

### 3.5 启动期路由编译裁剪（`src/api/core/lifecycle/routeCompiler.js`）

在 `ApiServer.#initApiServer()` 注册每条路由时生成冻结的 `CompiledRoute`：
- `preAuthGuards`：`[apiDisabledGuard, allowHostsGuard, ipDisabledGuard, tokenBucketGuard, ...(config.ignoreSecret ? [] : [needSecretGuard]), ...beforeAuthGuards]`；
- `postAuthGuards`：`[...afterAuthGuards]`；
- `compiledAuth`：`authEngine.compileRouteAuth(uniqueKey, config, { auditMode })`；
- `needsBodyDecoding`：`method === 'post' || method === 'put' || method === 'all'`（`GET` / `DELETE` 直接跳过 `MessageConverter`）；
- `hasPreCheck` / `hasPreHandle`：布尔标记，未定义时运行时零函数调用开销。

`ApiServer` 彻底移除对 `AsyncExecutor` 的依赖，统一在 `Tracer.run(...)` 内以原生 `async #executeRoute(req, res, route)` 编排 5 阶段。

---

## 四、废弃 `filter` 的全量清理清单与兼容性说明

已通过全仓库扫描（含 `k3s-deployments` 生产配置，确认 K3s 配置中**无** `api.filterDisabled` 引用），完整清理范围如下：

### 1. 物理移除项
- `src/api/core/pipeline/`（整个目录，由 `guards/` + `converters/` + `lifecycle/` 替代）
- `src/api/filters/`（整个目录，唯一文件 `awaitRssUpdatingFilter.js` 迁移重构为 `src/api/guards/awaitRssUpdatingGuard.js`）
- `src/common/constants/filterOrderConst.js`（已无核心魔数需求，扩展 Guard / Interceptor 直接用 `stage: 'beforeAuth' | 'afterAuth'` 与 `order`）
- `types/filterTypes.d.ts`（由 `types/lifecycleTypes.d.ts` 替代）
- `src/common/utils/defineUtil.js` 中的 `defineFilter`（替换为 `defineGuard` 与 `defineInterceptor`）

### 2. 配置与文档同步清理项
- `src/common/config/schemas/apiSchema.js`：移除 `filterDisabled` 字段定义，更新 section 描述；
- `resource/application-main.yaml`、`resource/application-dev.yaml`：移除 `api.filterDisabled: []`；
- 运行 `npm run gen:config-doc` 同步刷新 `docs/CONFIG_REFERENCE.md`（保证 `test/configRegistry.test.js` 的文档一致性校验 100% 通过）；
- `types/socketTypes.d.ts`：`ServerStartOptions` 移除 `apiFilters`，改为 `guards?: Array<ApiGuardModule>`、`interceptors?: Array<ApiHandlerInterceptor>`。

### 3. 行为变化与零破坏范围
- **正向安全行为变化**：`Content-Type` 校验从准入前下沉至准入后的 `MessageConverter` 阶段，未认证或 Secret 错误且缺少 `Content-Type` 的 POST 请求优先返回 `400/401/403`，不再提前暴露接口期望的报文类型且零 Body 读取；
- **零改动范围**：全站 37 个路由模块（230 个接口）、MCP 网关（`method: ALL` 自动保留 POST Body 解码）、SSE/WS 流式响应均无需任何业务改动；`src/core/infra/asyncExecutor.js` 仍供其他并发模块使用，保持不动。

---

## 五、实施与验收 Checklist

- [x] **1. 类型与定义工具升级**：新增 [`types/lifecycleTypes.d.ts`](../types/lifecycleTypes.d.ts)，更新 [`types/socketTypes.d.ts`](../types/socketTypes.d.ts) 与 [`src/common/utils/defineUtil.js`](../src/common/utils/defineUtil.js)（新增 `defineGuard`、`defineInterceptor`，移除 `defineFilter`），物理移除 `types/filterTypes.d.ts` 与 `src/common/constants/filterOrderConst.js`。
- [x] **2. 构建 Stage 1 内建准入守卫与业务 Guard**：
  - 新建 `src/api/core/guards/`（`apiDisabledGuard`、`allowHostsGuard`、`ipDisabledGuard`、`tokenBucketGuard`、`needSecretGuard`、`index.js`）；
  - 新建 [`src/api/guards/awaitRssUpdatingGuard.js`](../src/api/guards/awaitRssUpdatingGuard.js)（使用 `defineGuard`，自带 `enabled` 热开关），物理移除 `src/api/filters/`。
- [x] **3. 构建 Stage 2 可扩展 `MessageConverterRegistry`**：新建 [`src/api/core/converters/streamReader.js`](../src/api/core/converters/streamReader.js) 与 [`src/api/core/converters/index.js`](../src/api/core/converters/index.js)（合并 `contentType` + `requestBody`，内建 `json / form / text / multipart` 并支持 `register(mime, fn)` 扩展）。
- [x] **4. 构建路由编译器并重构 `ApiServer` 与启动入口**：
  - 新建 [`src/api/core/lifecycle/routeCompiler.js`](../src/api/core/lifecycle/routeCompiler.js)；
  - 重构 [`src/api/apiServer.js`](../src/api/apiServer.js)：移除 `AsyncExecutor` 与 `addApiFilters`，实现原生 `async #executeRoute()` 5 阶段编排，暴露 `addGuard(...)` / `addGuards(...)` / `addInterceptor(...)` / `registerMessageConverter(...)` / `getCompiledRoutes()`；
  - 更新 [`src/api/index.js`](../src/api/index.js)：改为扫描 `@/src/api/guards` 注册业务 Guard，彻底移除 `api.filterDisabled`；
  - 物理移除 `src/api/core/pipeline/`。
- [x] **5. 清理 `api.filterDisabled` 配置与重新生成配置文档**：
  - 移除 [`src/common/config/schemas/apiSchema.js`](../src/common/config/schemas/apiSchema.js)、[`resource/application-main.yaml`](../resource/application-main.yaml)、[`resource/application-dev.yaml`](../resource/application-dev.yaml) 中的 `filterDisabled`；
  - 执行 `npm run gen:config-doc` 更新 [`docs/CONFIG_REFERENCE.md`](../docs/CONFIG_REFERENCE.md)。
- [x] **6. 更新与补充单元测试并全量验证**：
  - 更新 [`test/multipartUtil.test.js`](../test/multipartUtil.test.js)（改测 `MessageConverterRegistry.decode()`）、[`test/routeAuthAudit.test.js`](../test/routeAuthAudit.test.js)（校验新 `guards / converters` 且确认 `src/api/filters` 与 `src/api/core/pipeline` 已物理移除）、[`test/authEnginePipeline.test.js`](../test/authEnginePipeline.test.js)（去除 `api.filterDisabled` 桩）；
  - 新增 [`test/apiServerLifecycle.test.js`](../test/apiServerLifecycle.test.js) 验证未认证 POST 优先 401、GET/ignoreSecret 静态裁剪、Guard `enabled()` 热切换、自定义 `MessageConverter` 解码与 `HandlerInterceptor` 三段式环绕（正常/异常/前置中断）；
  - 运行 `node --check` 与 16 个核心单测套件（含 `configRegistry.test.js`）100% 通过。
