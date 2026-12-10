# HttpKernel

基于 **Express 5** 与 **Node.js ESM** 的轻量级 HTTP 服务微内核。

`HttpKernel` 在 Express 的底层路由匹配之上，建立了一套**显式 4 阶段请求生命周期**与**正交扩展原语体系**（`Guard`、`MessageConverter`、`HandlerInterceptor`、`ResponseEncoder`、`ExceptionResolver`、`RequestContextWrapper`），支持启动期按路由静态裁剪编译、运行期原生 `async/await` 编排与优雅停机排水。

---

## 一、核心设计理念

1. **显式分层，职责正交**
   - **准入先于解码**：所有准入守卫（边缘防护、认证鉴权、业务互斥）严格运行在请求体解码之前，被拒绝的请求零 Body 读取，避免大报文内存放大与内容类型探测；
   - **入站与出站对称**：入站由可扩展的 `MessageConverterRegistry` 将字节流解码为 `req.body / req.files`，出站由可插拔的 `ResponseEncoder` 与 `ExceptionResolver` 统一编码响应或翻译异常；
   - **完整环绕能力**：`HandlerInterceptor` 位于解码之后，提供 `preHandle`（正序）、`postHandle`（逆序改写返回值）与 `afterCompletion`（`finally` 逆序异常隔离）三段式环绕。
2. **启动期按路由自裁剪编译**
   - 每个 `Guard` 与 `HandlerInterceptor` 均可声明 `compile(route)` 钩子：在启动期预编译策略并执行 Fail-Fast 配置校验，返回 `null` 即自动从该路由的执行链中裁剪；
   - `GET` / `DELETE` 等无请求体方法的路由在启动期自动标记跳过 `MessageConverter`，运行时零多余判断。
3. **动态热开关**
   - 守卫与拦截器通过可选的 `enabled()` 函数实时控制启停，请求体体积上限 `defaultBodyLimit` 支持传入动态 getter 函数，天然适配配置热更新。
4. **轻量独立，依赖极简**
   - 全部依赖通过构造参数与插件显式注入，无隐式全局状态；
   - 仅依赖 Node.js 内置模块（`http`、`querystring`）与 `express`、`cors`、`content-type`、`iconv-lite`；
   - 始终基于原生 `http.Server` 启动并暴露 `getHttpServer()` / `onHttpServerCreated()`，方便 WebSocket 等协议独立挂载。

---

## 二、模块结构

| 文件 | 职责 |
| :--- | :--- |
| `index.js` | 统一导出入口（`HttpKernel`、转换器、默认编解码器、编译器工具与 `define*` 辅助函数） |
| `httpKernel.js` | 核心 HTTP 服务器：插件装配、路由注册、原生 `async` 生命周期执行、`start()` / `stop()` 停机排水 |
| `routeCompiler.js` | 路由编译器：按 `order` 升序排序，对称执行 Guard / Interceptor 的 `compile(route)` 自裁剪 |
| `messageConverters.js` | 可扩展 MIME 请求体解码注册表（内置 `json`、`form`、`text`、`multipart`） |
| `streamReader.js` | 带字节上限保护的 HTTP 请求流读取器（超限立即销毁连接并返回 `413`） |
| `multipartParser.js` | 纯 `Buffer` 切片的 `multipart/form-data` 解析器（支持 RFC 5987 `filename*` 与无损二进制保留） |
| `defaultCodecs.js` | 内置默认 `ResponseEncoder`（裸 JSON / 204）与脱敏 `ExceptionResolver` |
| `defineHelpers.js` | `defineRoutes`、`resolveRouteConfig`、`defineGuard`、`defineInterceptor`、`definePlugin` 声明与配置解析辅助函数 |

---

## 三、请求生命周期

```mermaid
flowchart TD
    Req["HTTP Request (Express 匹配路由并解析 Path / Query / Params)"] --> Drain{"draining?"}
    Drain -- "是" --> E503["ExceptionResolver (503)"]
    Drain -- "否" --> Wrap["RequestContextWrapper (最外层洋葱包裹，如 Trace / 日志)"]
    Wrap --> S1["Stage 1: Guards (按 order 升序)\n启动期经 compile(route) 自裁剪，零 Body 读取"]
    S1 --> S2["Stage 2: MessageConverter\n仅 POST / PUT / ALL 执行：校验 acceptType -> 限流读流 -> MIME 解码"]
    S2 --> S3["Stage 3: HandlerInterceptor.preHandle\n启动期经 compile(route) 自裁剪，按 order 正序执行"]
    S3 --> S4["Stage 4: Route Handler\nresult = await callback(req, res)"]
    S4 --> S5a["HandlerInterceptor.postHandle (逆序，可替换返回值)"]
    S5a --> Enc["ResponseEncoder.encode(result)"]
    S1 -. "throw" .-> Err["ExceptionResolver.resolve(err)"]
    S2 -. "throw" .-> Err
    S3 -. "throw" .-> Err
    S4 -. "throw" .-> Err
    S5a -. "throw" .-> Err
    Enc --> Fin["finally: HandlerInterceptor.afterCompletion (逆序，异常隔离)"]
    Err --> Fin
```

---

## 四、快速开始

```js
import { HttpKernel, defineGuard, defineInterceptor, defineRoutes } from './index.js';

// 1. 定义自裁剪鉴权守卫（公开路由在启动期自动跳过）
const apiKeyGuard = defineGuard({
    name: 'apiKeyAuth',
    order: -500,
    compile: ({ config }) => {
        if (config.isPublic) return null;
        return (req) => {
            if (req.headers['x-api-key'] !== process.env.API_KEY) {
                throw { status: 401, code: -401, msg: 'Unauthorized.' };
            }
            req.caller = 'service-client';
        };
    }
});

// 2. 定义自裁剪参数校验拦截器（仅对声明 validateBody 的路由生效）
const validatorInterceptor = defineInterceptor({
    name: 'bodyValidator',
    order: -100,
    compile: ({ config }) => {
        if (typeof config.validateBody !== 'function') return null;
        return {
            preHandle: (req) => {
                req.body = config.validateBody(req.body);
            }
        };
    }
});

// 3. 声明路由模块（支持 basePath 与模块级 defaults 继承）
const userRoutes = defineRoutes({
    basePath: '/v1',
    defaults: { isPublic: false },
    '/health': {
        method: 'get',
        isPublic: true,
        callback: () => ({ status: 'ok' })
    },
    '/echo': {
        method: 'post',
        validateBody: (body) => ({ ...body, checked: true }),
        callback: (req) => ({ caller: req.caller, data: req.body })
    }
});

// 4. 创建内核、装配扩展并启动
const kernel = new HttpKernel({
    port: 3000,
    cors: true,
    logger: console,
    defaultBodyLimit: 2 * 1024 * 1024
});

kernel
    .addGuard(apiKeyGuard)
    .addInterceptor(validatorInterceptor)
    .addRoutes(userRoutes);

await kernel.start();
```

---

## 五、核心原语指南

### 5.1 路由声明（`defineRoutes`）

通过 `defineRoutes()` 以声明式对象定义一组路由：

- **`basePath`**：统一路径前缀；
- **`defaults`**：模块级默认配置，按 `{ ...defaults, ...routeConfig }` 浅合并到模块内每条路由，单条路由显式属性优先（传 `undefined` 可清除继承值）；
- **同路径多方法**：使用不同对象键并配合 `path` 显式指定相同相对路径（如键 `'/item/update'` 配置 `method: 'put', path: '/item'`）；
- **正则路径**：设置 `pathRegex: true` 将路径按正则表达式挂载；
- **内核原生识别字段**：`method`、`path`、`pathRegex`、`disabled`、`callback`、`acceptType`、`bodyLimit`；其余任意自定义字段（如鉴权策略、Schema 校验规则、响应开关）均透传给 `Guard`、`Interceptor`、`ResponseEncoder` 自由解释。

### 5.2 准入守卫（`Guard` — Stage 1）

所有位于 Body 解析之前的准入检查均实现为 `Guard`，统一按 `order` 数值升序执行（默认 `0`，同 `order` 保持稳定注册顺序）。宿主服务可按自身分层自定义 `order` 区间常量（例如边缘防护 `-1000 ~ -600`、认证鉴权 `-500`、业务守卫 `0`）。

```js
import { defineGuard } from './index.js';

export const maintenanceGuard = defineGuard({
    name: 'maintenanceMode',
    order: -1000,                          // 数值越小越先执行（默认 0）
    enabled: () => isMaintenanceActive(),  // 可选：动态热开关，false 时跳过
    compile: ({ config }) => {             // 可选：启动期预编译与自裁剪
        if (config.allowInMaintenance) return null;
        return () => {
            throw { status: 503, code: -503, msg: 'Service under maintenance.' };
        };
    }
});
```

- 无需启动期裁剪时，直接提供 `check(req, res, route)` 即可；
- 正常返回表示放行；抛出任意错误对象或异常即中止请求并交由 `ExceptionResolver` 处理。

### 5.3 入站协议解码（`MessageConverterRegistry` — Stage 2）

仅对 `POST`、`PUT` 与 `ALL`（实际请求为 `POST/PUT` 时）路由执行，依次完成 `Content-Type` 与路由 `acceptType` 校验、受限流读取、MIME 转换器解码并挂载 `req.body`（及可选 `req.files`）。

- **内建转换器**：`application/json`、`application/x-www-form-urlencoded`、`text/plain`、`multipart/form-data`；
- **`acceptType`**：支持单字符串或数组（缺省为 `'application/json'`）；
- **动态体积上限**：构造选项 `defaultBodyLimit` 或 `setDefaultBodyLimit()` 均支持传入固定字节数或动态函数 `() => number`，单条路由可通过 `bodyLimit` 单独覆写；
- **注册自定义转换器**：

```js
import { createConverterResult } from './index.js';

// 返回普通值：直接挂载为 req.body
kernel.registerMessageConverter('application/vnd.custom+json', (buffer, { charset }) => {
    return JSON.parse(buffer.toString(charset || 'utf8'));
});

// 需同时挂载 req.body 与 req.files 时，使用 createConverterResult
kernel.registerMessageConverter('application/x-bundle', (buffer) => {
    return createConverterResult({ body: { length: buffer.length }, files: [{ data: buffer }] });
});
```

### 5.4 处理器环绕拦截器（`HandlerInterceptor` — Stage 3 & 5）

位于 `MessageConverter` 之后，适合依赖 `req.body` 或鉴权主体、或需要环绕 Handler 前后执行的横切逻辑（参数校验、字段解密、审计、耗时指标、响应体加工）：

```js
import { defineInterceptor } from './index.js';

kernel.addInterceptor(defineInterceptor({
    name: 'timingAudit',
    order: 10,
    enabled: () => true,
    match: (route) => route.routePath.startsWith('/v1/'),
    preHandle: (req) => {
        req._startAt = Date.now();
    },
    postHandle: (_req, _res, _route, result) => {
        // 返回非 undefined 值时替换原响应数据
        return result;
    },
    afterCompletion: (req, _res, route, error) => {
        const costMs = Date.now() - req._startAt;
        console.info(`[Audit] ${route.uniqueKey} ${costMs}ms ${error ? 'ERR' : 'OK'}`);
    }
}));
```

- **启动期自裁剪**：与 `Guard` 对称，可提供 `compile(route)` 返回裁剪后的 `{ preHandle?, postHandle?, afterCompletion? }` 或 `null`；
- **严格对称顺序**：`preHandle` 按 `order` 正序执行；`postHandle` 仅在 Handler 成功返回时按逆序执行；`afterCompletion` 在 `finally` 中仅对**已成功通过 `preHandle` 的拦截器**逆序执行，内部异常自动隔离记日志，不覆盖主错误。

### 5.5 出站编解码、上下文包装与插件组合

- **出站编码器与异常解析器**：内核默认输出裸 JSON（`undefined` 返回 `204`）并对未知运行时 `Error` 做脱敏兜底（不泄露原始 `Error.message`）。业务服务可替换为自定义信封或 RFC 7807 错误格式：
  ```js
  kernel.setResponseEncoder({
      encode(data, { res }) {
          if (res.destroyed || res.writableEnded || res.headersSent) return;
          res.json({ code: 0, message: 'OK', data });
      }
  });

  kernel.setExceptionResolver({
      resolve(err, { res, logger }) {
          if (err instanceof Error) logger.error(err);
          if (res.destroyed || res.writableEnded) return;
          res.status(err?.status || 500).json({
              code: err?.code ?? -1,
              message: err?.msg || 'Server Error.'
          });
      }
  });
  ```
- **最外层请求上下文包装（`wrapRequest`）**：用于挂载 `AsyncLocalStorage` 链路追踪、OpenTelemetry Span 或全局访问日志，支持多层洋葱嵌套：
  ```js
  kernel.wrapRequest((req, res, route, next) => {
      return traceStorage.run({ traceId: crypto.randomUUID() }, () => next());
  });
  ```
- **原生 `http.Server` 协议扩展（`onHttpServerCreated`）**：监听底层 `http.Server` 创建事件以挂载 WebSocket `upgrade` 或其他协议处理器：
  ```js
  kernel.onHttpServerCreated((httpServer) => {
      httpServer.on('upgrade', (req, socket, head) => { /* 分发长连接协议 */ });
  });
  ```
- **插件打包（`definePlugin`）**：将一组相关 Guard、Converter、Interceptor、Codec 或 ContextWrapper 封装为一个可复用插件，通过 `kernel.use(plugin)` 一键装配：
  ```js
  import { definePlugin } from './index.js';

  export const observabilityPlugin = definePlugin((kernel) => {
      kernel.wrapRequest(/* ... */);
      kernel.addInterceptor(/* ... */);
  });

  kernel.use(observabilityPlugin);
  ```

---

## 六、API 速查

| 接口 | 说明 |
| :--- | :--- |
| `new HttpKernel(options)` | 构造选项：`port`、`cors`、`logger`、`defaultBodyLimit`、`messageConverters`、`responseEncoder`、`exceptionResolver` |
| `configure(options)` | 启动前增量更新基础配置 |
| `use(plugin)` | 装配 `HttpKernelPlugin` |
| `addGuard(guard)` / `addGuards(list)` | 注册单个或批量准入守卫 |
| `addInterceptor(it)` / `addInterceptors(list)` | 注册单个或批量处理器环绕拦截器 |
| `registerMessageConverter(mime, fn)` | 注册或覆盖指定 MIME 类型的请求体转换器 |
| `wrapRequest(wrapper)` | 注册最外层请求上下文包装器 |
| `setResponseEncoder(encoder)` | 替换出站响应编码器 |
| `setExceptionResolver(resolver)` | 替换全局异常解析器 |
| `onHttpServerCreated(hook)` | 注册原生 `http.Server` 创建后的挂载钩子 |
| `addRoutes(routeModule)` | 注册路由模块（支持 `basePath` 与 `defaults`） |
| `start()` | 编译路由、创建 `http.Server`、触发挂钩并开始监听，返回 `Promise<http.Server>` |
| `stop({ graceMs = 3000 })` | 进入停机排水状态（新请求返回 `503`），等待存量连接优雅关闭，超时强制清理 |
| `getHttpServer()` / `getListeningAddress()` | 获取原生 `http.Server` 与实际监听地址 |
| `getMessageConverters()` / `getLogger()` | 获取当前转换器注册表与日志器实例 |
| `getRouteMappings()` / `getCompiledRoutes()` | 只读自省已注册路由配置与启动期编译裁剪结果 |
| `ready()` / `draining()` | 查询服务运行与停机排水状态 |

---

## 七、优雅停机与测试实践

- **优雅停机**：宿主进程可在监听到 `SIGINT` / `SIGTERM` 时调用 `await kernel.stop({ graceMs: 3000 })`，期间新请求立即收到 `503`，存量连接在宽限期内自然完成。
- **隔离集成测试**：实例化 `new HttpKernel({ port: 0, logger: silentLogger })` 可分配随机空闲端口并发起真实 HTTP 请求，测试结束后调用 `await kernel.stop({ graceMs: 200 })` 释放端口；同时可通过 `kernel.getCompiledRoutes()` 直接断言每条路由的守卫、拦截器与 Body 解码裁剪结果。
