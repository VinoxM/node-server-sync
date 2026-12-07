# 统一 MCP Server 底座与聚合网关架构设计 (`node-server`)

> 本文档为 `node-server` 将既有 Magic Book Todo MCP 能力抽象为**框架级通用 MCP Server 底座（方案 B + 聚合网关）**的完整架构设计、接口契约与实施清单，使 `magicBook`、`media`、`anime`、`schedule`、`notification` 等模块均可以低成本、声明式方式对外提供标准 MCP 能力。  
> 前序基线设计参见 [`todo/Todo-MagicBookTodoMcp.md`](./Todo-MagicBookTodoMcp.md)。

---

## 一、设计背景与架构目标

### 1. 现状痛点
当前 [`todoMcpApi.js`](../src/api/routes/magicBook/todoMcpApi.js) 与 [`todoMcpService.js`](../src/modules/magicBook/service/todoMcpService.js) 已跑通 `/mcp/todo` 端到端链路，但存在以下复用瓶颈：
- **传输与协议样板耦合在业务路由中**：`StreamableHTTPServerTransport` 挂载、JSON-RPC 错误响应、`ignoreSecret`/`needAuth: false`/`ignoreReturn`/`res.__customPiped` 标记、`res.on('close')` 回收逻辑散落在 `magicBook` 路由内，新模块接入只能复制粘贴。
- **鉴权与守卫逻辑无法跨模块复用**：Bearer Token 提取、PAT 校验、Scope 权限拦截、`__throwMessage` 错误映射与未知异常脱敏均内联在 `todoMcpApi.js` / `todoMcpService.js` 中。
- **PAT Scope 体系强绑定 Todo**：[`apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js) 与 [`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) 中硬编码了 `todo:read` / `todo:write` 白名单及「写隐含读」逻辑，无法平滑支撑多领域 Scope 与运维类高权限隔离。
- **缺少统一的多模块聚合入口**：当接入模块增多时，若仅支持独立端点，用户需要在 Agent 客户端逐一配置多个 MCP Server URL。

### 2. 核心架构目标
1. **对齐仓库一等公民扩展规范**：参照现有 `src/api/sockets`（`defineSocketChannel`）、`src/api/sse`（`defineSSEChannel`）、`src/jobs/schedule`（`defineScheduleJob`）风格，引入 `src/api/mcp/` 目录与 `defineMcpModule` 声明式注册机制，由 [`src/api/index.js`](../src/api/index.js) 启动期自动扫描加载。
2. **双形态端点并存（分模块端点 + 聚合网关）**：
   - **独立模块端点（`/mcp/<endpoint>`）**：如 `/mcp/todo`、`/mcp/schedule`，保留精简工具名，适配专注单一领域的 Agent，且完全向后兼容既有 `/mcp/todo` 契约。
   - **聚合网关端点（`/mcp`）**：单 URL 接入，基于当前请求来源（CIDR/Host）与 Token 拥有的 `scopes`，动态聚合有权限模块的 Tools / Resources / Prompts，自动加模块命名空间前缀防冲突。
3. **兼容「多用户数据模块」与「单机/管理员运维模块」**：
   - `auth_user` 表当前无 `role` 字段，仓库既有权限模型通过「登录客户端类型（`NEED_AUTH_CLIENT.MANAGE` vs `MAGIC_BOOK_ALL_CLIENTS`）+ 网络访问控制（`allowLanCIDR`）」实现分级隔离。
   - 改造 PAT 签发机制支持按 `clientId` 约束可签发的 Scope 范围（如仅 `MANAGE` 客户端可签发运维类 Scope），同时在 MCP 模块级支持 `allowCIDR`、`allowHosts`、`accessGuard` 与自定义 `auth` 策略。
4. **纵深安全与零数据库迁移成本**：
   - `user_api_tokens.scopes` 列本身存储 JSON 数组文本，扩展多领域 Scope **无需修改 SQLite 表结构（零 DDL 变更）**。
   - 保持 `AGENTS.md` 安全红线：业务错误仅透传 `__throwMessage` 产生的 `err.msg`，未知异常记入 `__log.error` 并返回安全兜底提示。

---

## 二、整体架构与启动链路

### 1. 分层架构图

```mermaid
flowchart TD
    Client["MCP Client (Antigravity / Claude Code / Cursor / VS Code)"]
    Client -->|"POST /mcp/todo (独立领域端点)"| ApiServer["apiServer.js + 全局 Filters<br/>(allowHosts / tokenBucket / requestBody)"]
    Client -->|"POST /mcp (聚合网关端点)"| ApiServer

    ApiServer --> HttpAdapter["src/core/mcp/mcpHttpAdapter.js<br/>(StreamableHTTP 无状态传输 + JSON-RPC 兜底)"]
    HttpAdapter --> Auth["src/core/mcp/mcpAuth.js<br/>(Bearer 提取 + PAT / OAuth / 自定义策略)"]
    HttpAdapter --> Registry["src/core/mcp/mcpRegistry.js<br/>(自动扫描 src/api/mcp/ + 冲突校验 + 网关准入过滤)"]

    Registry --> Factory["src/core/mcp/mcpServerFactory.js<br/>(McpServer 装配 + Scope 守卫 + 脱敏日志)"]
    Factory --> ModTodo["src/api/mcp/todoMcp.js<br/>(defineMcpModule)"]
    Factory --> ModFuture["src/api/mcp/xxxMcp.js<br/>(未来: schedule / media / anime...)"]

    ModTodo --> TodoSvc["modules/magicBook/service/todoMcpService.js<br/>(纯领域编排)"]
    Auth --> PatSvc["modules/account/service/apiTokenService.js<br/>(通用 Scope 注册表 + 30s 缓存)"]
```

### 2. 启动期加载链路（与 `apiServer.js` 无缝集成）

在 [`src/api/index.js`](../src/api/index.js) 的 `startServer()` 中，于 `instance.start()` 之前执行 MCP 加载（与 `routes`、`sockets` 加载处于同一生命周期阶段）：

1. 扫描 `@/src/api/mcp`（递归，忽略 `index.js`），逐个校验并注册通过 `defineMcpModule(...)` 导出的模块定义到 `mcpRegistry`；
2. 过滤 `application-main.yaml` 中 `mcp.disabled` 指定的禁用模块以及 `module.disabled === true` 的模块；
3. 启动期执行 **Fail-Fast 静态校验**：
   - 校验 `endpoint` 唯一且合法（仅允许 `[a-z0-9-]+`，不可与聚合网关冲突）；
   - 校验模块内 Tool / Resource / Prompt 名称不重复；
   - 校验聚合网关启用后，各参与聚合模块的最终 Tool 名称（含命名空间前缀或 `gatewayName`）、Prompt 名称、Resource URI 全局不冲突；
4. 为每个已启用模块生成一个显式的 `ApiRouteConfig`（挂载至 `/mcp/<endpoint>`），并按配置为聚合网关生成一个显式路由（挂载至 `/mcp`），统一调用 `instance.addApiMapping(mcpRoutes)` 注册到 `apiServer`；
5. **为何采用“逐模块显式静态路由”而非 `/mcp/:module` 通配路由？**
   - 每个模块可直接将自身的 `allowCIDR`、`allowHosts`、`bodyLimit`、`ignoreAccessPrint` 透传到 `ApiRouteConfig`，**零改造成本复用现有 `allowHostsFilter`、`apiDisabledFilter`、`tokenBucketFilter`、`requestBodyFilter`**；
   - 启动日志清晰打印 `[Server] Request mapping registered: [ALL ] /mcp`、`[ALL ] /mcp/todo`；
   - 禁用模块直接不注册路由（自然返回 404）。

---

## 三、声明式模块契约 (`defineMcpModule` & `types/mcpTypes.d.ts`)

在 [`src/common/utils/defineUtil.js`](../src/common/utils/defineUtil.js) 中新增 `defineMcpModule(config)`，并在 `types/mcpTypes.d.ts` 中提供完整 TypeScript 类型定义。

### 1. 核心类型契约 (`types/mcpTypes.d.ts`)

```ts
import type { z } from 'zod';
import type { ApiRequest } from './routeTypes.d.ts';

/** 标准化 MCP 鉴权上下文（所有鉴权策略统一产出） */
export interface McpAuthContext {
  /** 鉴权来源策略标识，如 'pat' | 'oauth' | 'custom' */
  strategy: string;
  /** 令牌/会话唯一 ID */
  tokenId: string;
  /** 绑定用户 UID（系统级静态令牌可为 null） */
  uid: number | null;
  /** 令牌名称/主体标识 */
  name: string;
  /** 脱敏前缀，如 'mbt_9f3a1c2b' */
  tokenPrefix: string;
  /** 标准化的调用端设备标识，默认 `mcp:${tokenPrefix || 'agent'}` */
  deviceId: string;
  /** 授予的权限 Scope 列表 */
  scopes: string[];
  /** 调用来源真实 IP */
  clientIp: string;
  /** 原始扩展元数据（供 OAuth/自定义策略透传） */
  extra?: Record<string, any>;
}

/** 传给 Tool / Resource / Prompt handler 的运行时上下文 */
export interface McpToolContext {
  readonly auth: Readonly<McpAuthContext>;
  readonly uid: number | null;
  readonly deviceId: string;
  readonly clientIp: string;
  readonly moduleName: string;
  readonly isGateway: boolean;
  readonly req: ApiRequest;
}

/** 单个 MCP Tool 声明 */
export interface McpToolDefinition {
  /** 独立端点中的工具名，如 'list_tabs' */
  name: string;
  /** 可选：在聚合网关 `/mcp` 中的覆盖名；省略时按 `${namespace}_${name}` 生成 */
  gatewayName?: string;
  /** 工具功能描述（面向 LLM） */
  description: string;
  /** Zod Raw Shape 入参定义 */
  inputSchema?: Record<string, z.ZodTypeAny>;
  /** 所需权限 Scope（字符串或字符串数组，满足全部才放行；为空表示仅需通过模块鉴权） */
  scopes?: string | string[];
  /** 工具注解（透传给 MCP SDK annotations，如 readOnlyHint / destructiveHint） */
  annotations?: Record<string, any>;
  /**
   * 业务执行函数：
   * - 返回普通 JS 对象/数组/字符串时，底座自动封装为 `{ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }`；
   * - 若返回值已包含合法 MCP 结果结构（含 `content` 数组且标记 `__rawMcpResult: true` 或标准 CallToolResult），则原样透传。
   */
  handler: (args: Record<string, any>, ctx: McpToolContext) => any | Promise<any>;
}

/** 单个 MCP Resource 声明（支持静态 URI 与 ResourceTemplate） */
export interface McpResourceDefinition {
  name: string;
  /** 静态 URI 字符串（如 'magicbook://todo/tabs'）或 MCP ResourceTemplate 实例 */
  uri: string | any;
  title?: string;
  description?: string;
  mimeType?: string;
  scopes?: string | string[];
  handler: (uri: URL, variables: Record<string, any>, ctx: McpToolContext) => any | Promise<any>;
}

/** 单个 MCP Prompt 声明 */
export interface McpPromptDefinition {
  name: string;
  gatewayName?: string;
  title?: string;
  description?: string;
  argsSchema?: Record<string, z.ZodTypeAny>;
  scopes?: string | string[];
  handler: (args: Record<string, any>, ctx: McpToolContext) => any | Promise<any>;
}

/** 鉴权配置 */
export interface McpAuthConfig {
  /** 允许的内置策略列表，默认 ['pat']（预留 'oauth'） */
  strategies?: Array<'pat' | 'oauth'>;
  /** 自定义鉴权函数（优先级高于内置策略，返回 McpAuthContext 或 null） */
  authenticate?: (req: ApiRequest) => McpAuthContext | null | Promise<McpAuthContext | null>;
  /** 鉴权通过后的模块级二次准入校验（如限定特定 uid/条件） */
  accessGuard?: (auth: McpAuthContext, req: ApiRequest) => boolean | Promise<boolean>;
}

/** MCP 模块声明配置（供 defineMcpModule 使用） */
export interface McpModuleConfig {
  /** MCP Server 标识名，如 'magic-book-todo' */
  name: string;
  /** 独立端点路径段（挂载为 `/mcp/${endpoint}`），如 'todo' */
  endpoint: string;
  /** 聚合网关命名空间前缀，默认同 endpoint */
  namespace?: string;
  /** 版本号，默认 '1.0.0' */
  version?: string;
  /** WWW-Authenticate realm 标识，默认同 name */
  realm?: string;
  /** 模块描述（用于日志与未来元数据自省） */
  description?: string;
  /** 是否禁用当前模块，默认 false */
  disabled?: boolean;
  /** 是否允许被聚合到总网关 `/mcp`，默认 true */
  includeInGateway?: boolean;
  /** 在聚合网关中是否为 Tool/Prompt 自动加 `${namespace}_` 前缀，默认 true */
  gatewayPrefix?: boolean;
  /**
   * 独立端点中是否隐藏当前 Token 无权调用的工具/资源/提示词：
   * - false（默认，与既有 `/mcp/todo` 行为一致）：`tools/list` 全量展示，调用无权工具时返回 `isError: true`；
   * - true：`tools/list` 阶段即过滤无权项（聚合网关强制默认为 true）。
   */
  hideUnauthorized?: boolean;
  /** 鉴权配置，默认 `{ strategies: ['pat'] }` */
  auth?: McpAuthConfig;
  /** 路由级网络白名单（直接透传到 ApiRouteConfig，并在聚合网关中二次校验） */
  allowCIDR?: string[];
  allowHosts?: string[];
  /** 可选：覆盖请求体体积上限 */
  bodyLimit?: number;
  /** 声明的 Tools / Resources / Prompts */
  tools?: McpToolDefinition[];
  resources?: McpResourceDefinition[];
  prompts?: McpPromptDefinition[];
}
```

### 2. 返回值与错误处理约定
- **正常返回**：Tool `handler` 直接返回纯业务对象（如 `{ tabs: [...] }`），由底座统一 `JSON.stringify(data, null, 2)` 封装为 MCP `text` content；若未来某工具需要返回图片/多段 content，可返回标准 MCP CallToolResult（配合辅助函数 `rawMcpResult(result)` 明确标记，避免与业务字段 `content` 冲突）。
- **业务错误**：捕获业务代码通过 `__throwMessage(...)` 抛出的带 `err.msg` 的对象，返回 `{ isError: true, content: [{ type: 'text', text: String(err.msg) }] }`。
- **未知异常**：严禁透传原始 `Error.message` 或堆栈；统一记入 `__log.error('[MCP:<module>] Unexpected error in tool <name>:', err)`，仅向客户端返回安全兜底提示（如 `Internal server error while executing tool '<name>'.`）。

---

## 四、核心底座模块详细设计 (`src/core/mcp/`)

### 1. `src/core/mcp/mcpAuth.js` — 可插拔鉴权器
- `extractBearerToken(req)`：统一从 `Authorization` 头解析 `Bearer <token>`。
- 内置策略映射：
  - `pat`：识别 `API_TOKEN_PREFIX`（`mbt_`），调用 `apiTokenService.verifyApiToken(rawToken, ip)`，构造标准化 `McpAuthContext`（`strategy: 'pat'`, `uid`, `tokenPrefix`, `deviceId: 'mcp:' + tokenPrefix`, `scopes`, `clientIp`）。
  - `oauth`（预留插槽）：未来接入 OAuth 2.1 / OIDC JWT 验签时仅在此注册策略实现，所有模块零改动。
- `authenticateMcpRequest(req, authConfig)`：
  1. 若配置了 `authConfig.authenticate`，优先执行；
  2. 否则按 `authConfig.strategies`（默认 `['pat']`）依次匹配校验；
  3. 鉴权成功后若配置了 `authConfig.accessGuard(authCtx, req)`，执行二次校验；未通过按权限不足处理（独立端点返回 403 JSON-RPC 错误；聚合网关中仅跳过该模块）。

### 2. `src/core/mcp/mcpServerFactory.js` — Server 装配与安全守卫
提供两个核心工厂函数：
- `createModuleMcpServer(moduleConfig, authCtx, req)`：为独立模块端点构建 `McpServer`。
- `createGatewayMcpServer(gatewayConfig, eligibleModules, authCtx, req)`：为聚合网关构建 `McpServer`。

内部共用统一注册与守卫逻辑：
- **`hasRequiredScopes(scopeSet, requiredScopes)`**：支持 `undefined`（免 scope）、单字符串、字符串数组（AND 语义）。
- **可见性过滤**：当 `hideUnauthorized === true` 时，若 `!hasRequiredScopes(scopeSet, item.scopes)`，直接跳过 `server.registerTool / registerResource / registerPrompt`，减少 LLM 上下文 token 消耗与误调用。
- **运行期强守卫（纵深防御）**：无论是否开启 `hideUnauthorized`，所有注册进 `McpServer` 的 handler 一律包裹 `wrapToolHandler` / `wrapResourceHandler` / `wrapPromptHandler`：
  1. 再次校验 `hasRequiredScopes`，缺失时返回明确的 `Permission denied: current token lacks required scope(s): ...`；
  2. 记录开始时间，执行业务 `handler(args, ctx)`；
  3. 捕获业务错误 vs 未知异常并做安全脱敏；
  4. 记录结构化审计日志（`[MCP] [<endpoint>] tool=<name> uid=<uid> token=<prefix> status=<ok|biz_err|err> cost=<ms>ms`），绝不打印敏感入参明文或 token。
- **完整支持三类原语**：
  - `tools` → `server.registerTool(name, { description, inputSchema, annotations }, wrappedHandler)`
  - `resources` → `server.registerResource(name, uri, { title, description, mimeType }, wrappedHandler)`
  - `prompts` → `server.registerPrompt(name, { title, description, argsSchema }, wrappedHandler)`

### 3. `src/core/mcp/mcpHttpAdapter.js` — Streamable HTTP 适配层
- `sendJsonRpcError(res, httpStatus, code, message, extraHeaders)`：幂等安全发送标准 JSON-RPC 2.0 错误体（判断 `res.headersSent || res.writableEnded`）。
- `createMcpHttpHandler({ realm, auth, createServer, logTag })`：返回标准的 Express/ApiServer `callback(req, res)`：
  1. 设置 `res.__customPiped = true`；
  2. 执行 `authenticateMcpRequest(req, auth)`，失败返回 HTTP `401` + `WWW-Authenticate: Bearer realm="<realm>"` + JSON-RPC `-32001`；
  3. 校验 `req.method === 'POST'`，非 POST 返回 HTTP `405` + `Allow: POST` + JSON-RPC `-32000`（无状态模式规范）；
  4. 调用 `createServer(authCtx, req)` 获取本次请求的轻量 `McpServer` 实例；
  5. 创建 `new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`；
  6. 绑定 `res.on('close', ...)` 安全释放 `transport.close()` 与 `server.close()`；
  7. 执行 `await server.connect(transport)` 与 `await transport.handleRequest(req, res, req.body)`，异常兜底返回 HTTP `500` JSON-RPC `-32603`。
- `buildMcpRouteConfig(handler, routeOptions)`：产出符合 `ApiRouteConfig` 的路由对象，统一注入：
  ```js
  {
      method: ALL,
      ignoreSecret: true,
      needAuth: false,
      ignoreReturn: true,
      ignoreReturnPrint: true,
      allowCIDR: routeOptions.allowCIDR,
      allowHosts: routeOptions.allowHosts,
      bodyLimit: routeOptions.bodyLimit,
      callback: handler
  }
  ```

### 4. `src/core/mcp/mcpRegistry.js` — 模块注册表与路由生成器
- 维护已注册模块列表（按 `endpoint` 索引），提供 `registerMcpModule(config)`、`getMcpModules()`、`getMcpModule(endpoint)`、`clearMcpRegistry()`（便于单元测试隔离）。
- 提供 `loadMcpModules(folder = '@/src/api/mcp')`：
  - 读取 `__env.get('mcp.disabled', [])`；
  - 使用 [`importFolderScripts`](../src/common/utils/importUtil.js) 扫描并注册所有非禁用模块；
  - 执行启动期静态冲突校验（重复 `endpoint`、重复 Tool/Prompt/Resource 名称）。
- 提供 `buildMcpApiMappings()`：
  - 将每个已注册模块构建为 `/mcp/<endpoint>` 路由；
  - 当 `__env.get('mcp.gateway.enable', true)` 为真时，构建聚合网关路由（默认 `/mcp`）；
  - 返回 `ApiRouteModule` 对象，供 [`src/api/index.js`](../src/api/index.js) 直接注入 `apiServer.addApiMapping(...)`。

---

## 五、聚合网关 (`/mcp`) 详细设计

### 1. 请求级动态模块准入机制
聚合网关挂载在 `/mcp`（本身默认不强制限制内网，以便公网多用户 PAT 可访问 `todo` 等公开能力），但在单次请求内聚合模块时，**必须逐一校验每个候选模块的准入条件**，避免权限泄露或绕过内网限制：

| 校验项 | 判定规则 | 不满足时行为 |
| :--- | :--- | :--- |
| 网关开关 | `module.includeInGateway !== false` | 从本次网关聚合中排除 |
| 鉴权策略兼容 | 若模块定义了自定义 `auth.authenticate` 且未显式声明兼容网关策略 | 仅通过独立端点访问，网关中排除 |
| 网络边界（CIDR / Host） | 若模块声明了 `allowCIDR` 或 `allowHosts`，复用公共网段/域名匹配工具校验当前 `req` | 公网请求自动排除内网运维模块（工具不可见且不可调用） |
| 模块二次守卫 | 若模块声明了 `auth.accessGuard`，执行 `await accessGuard(authCtx, req)` | 返回 `false` 或抛错时排除该模块 |
| 工具/资源/提示词 Scope | 网关强制 `hideUnauthorized: true`，按 `authCtx.scopes` 过滤 | 仅暴露当前 Token 有权访问的项，同时保留运行期二次校验 |

> **网段校验复用**：从 [`allowHostsFilter.js`](../src/api/filters/allowHostsFilter.js) 中将 `checkSubnet` / Host 匹配逻辑抽为纯辅助函数（如 `src/common/utils/hostMatchUtil.js`），供 `allowHostsFilter` 与 `mcpRegistry` 聚合网关共同复用，确保两处行为 100% 一致。

### 2. 命名空间防冲突规则
- **独立端点 `/mcp/todo`**：Tool 名保持原样（`list_tabs`、`create_todo` 等），完全兼容既有契约。
- **聚合网关 `/mcp`**：
  - 默认命名规则：`${module.namespace || module.endpoint}${separator}${tool.name}`（默认分隔符 `_`，例如 `todo_list_tabs`、`todo_create_todo`、`schedule_get_snapshots`）；
  - 若某个 Tool 显式配置了 `gatewayName`，优先使用 `gatewayName`；
  - 若模块设置 `gatewayPrefix: false`，则不自动加前缀；
  - 启动期 `mcpRegistry` 校验所有参与网关聚合的最终名称，若发现冲突直接抛出明确错误并阻断启动，杜绝运行时静默覆盖。

### 3. 客户端接入方式对比

**方式 A：按领域接入独立端点（上下文最精简，向后兼容）**
```json
{
  "mcpServers": {
    "magic-book-todo": {
      "url": "https://<your-domain>/mcp/todo",
      "headers": {
        "Authorization": "Bearer mbt_9f3a1c2b_..."
      }
    }
  }
}
```

**方式 B：接入聚合网关（单 URL，按 PAT Scopes 自动装配多模块工具）**
```json
{
  "mcpServers": {
    "node-server": {
      "url": "https://<your-domain>/mcp",
      "headers": {
        "Authorization": "Bearer mbt_9f3a1c2b_..."
      }
    }
  }
}
```

---

## 六、PAT Scope 体系通用化改造 (`account`)

### 1. 注册表化常量 ([`src/modules/account/constants/apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js))
将当前写死的两个 Todo Scope 升级为**带分组、描述、隐含依赖与可签发客户端限制**的结构化注册表（保持 `API_TOKEN_SCOPES.TODO_READ` / `TODO_WRITE` 导出完全兼容）：

```js
import { MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';

export const API_TOKEN_PREFIX = 'mbt_';

export const API_TOKEN_SCOPES = Object.freeze({
    TODO_READ: 'todo:read',
    TODO_WRITE: 'todo:write'
    // 后续新模块按 `<domain>:<action>` 命名扩展，例如：
    // SCHEDULE_READ: 'schedule:read',
    // SCHEDULE_WRITE: 'schedule:write',
    // MEDIA_READ: 'media:read',
});

/**
 * Scope 元数据注册表：统一管理分组、描述、隐含前置权限与允许签发的客户端白名单
 */
export const API_TOKEN_SCOPE_DEFINITIONS = Object.freeze([
    {
        scope: API_TOKEN_SCOPES.TODO_READ,
        group: 'magicBook',
        label: 'Todo 只读',
        description: '查看待办页签与待办事项列表',
        implies: [],
        allowedClients: Object.freeze([...MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT.MANAGE])
    },
    {
        scope: API_TOKEN_SCOPES.TODO_WRITE,
        group: 'magicBook',
        label: 'Todo 读写',
        description: '创建、修改、完成与删除待办事项及页签',
        implies: [API_TOKEN_SCOPES.TODO_READ],
        allowedClients: Object.freeze([...MAGIC_BOOK_ALL_CLIENTS, NEED_AUTH_CLIENT.MANAGE])
    }
]);
```

- **通用隐含权限展开**：[`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) 的 `normalizeScopes(rawScopes, { clientId } = {})` 不再写死 `TODO_WRITE -> TODO_READ`，而是根据 `API_TOKEN_SCOPE_DEFINITIONS` 自动展开 `implies` 依赖链（含去重防环）。
- **按客户端控制签发边界**：当传入 `clientId` 时（来自 `req.userInfo.clientId`），校验申请的每个 `scope` 是否在该 Scope 的 `allowedClients` 白名单内。
  - 例如：未来新增 `schedule:write` 时仅配置 `allowedClients: [NEED_AUTH_CLIENT.MANAGE]`，从而保证 Magic Book 普通客户端绝对无法签发运维类高危 Scope。
- **默认 Scope 兼容**：未传 `scopes` 时仍默认签发 `[TODO_READ, TODO_WRITE]`（或仅取当前 `clientId` 允许的默认集合），保证既有 `node-todo` 前端与单元测试行为不变。

### 2. 新增 Scope 元数据查询接口 ([`src/api/routes/account/apiTokenApi.js`](../src/api/routes/account/apiTokenApi.js))
新增 `POST /account/api-token/scopes`（与同文件 `/create`、`/list`、`/revoke` 保持一致的 `needAuth` 与 `needSecret`）：
- 根据当前 `req.userInfo.clientId` 过滤返回当前客户端有权签发的 Scope 元数据列表（`scope`, `group`, `label`, `description`, `implies`）；
- 供未来管理后台（`node-manage`）或 `node-todo` 动态渲染权限勾选面板，无需前端硬编码 Scope 列表。

---

## 七、配置项与代码目录变更规划

### 1. `resource/application-main.yaml` 新增配置段
```yaml
api:
  tokenBucket:
    needToken:
      - /magic-book/vault/envelope
      - /magic-book/vault/import
      - /mcp/*                 # 由 /mcp/todo 调整为覆盖所有 MCP 端点（含聚合网关 /mcp）
  ipBlocker:
    blockIgnore:
      - /mcp/*                 # 保持已有配置，避免 Agent 连续工具调用触发误封

mcp:
  disabled: []                 # 按模块 endpoint 或文件名禁用，如 ['todo']
  gateway:
    enable: true               # 是否挂载聚合网关 /mcp
    path: /mcp                 # 聚合网关路由路径
    name: node-server-mcp      # 聚合网关 MCP Server 名称
    version: 1.0.0
    toolNameSeparator: "_"     # 聚合网关命名空间分隔符
```

### 2. 文件变更全景

```text
node-server/
├── resource/
│   └── application-main.yaml                     # [修改] 新增 mcp 配置段，tokenBucket.needToken 扩展为 /mcp/*
├── types/
│   └── mcpTypes.d.ts                             # [新增] MCP 模块/工具/资源/提示词/鉴权上下文完整类型定义
├── src/
│   ├── common/utils/
│   │   ├── defineUtil.js                         # [修改] 新增 defineMcpModule 辅助函数
│   │   └── hostMatchUtil.js                      # [新增] 从 allowHostsFilter 抽离公共 Host/CIDR 匹配函数
│   ├── core/mcp/
│   │   ├── mcpAuth.js                            # [新增] Bearer 提取、PAT 策略、OAuth 扩展口与 accessGuard
│   │   ├── mcpServerFactory.js                   # [新增] McpServer 装配、Scope 守卫、安全错误兜底、审计日志
│   │   ├── mcpHttpAdapter.js                     # [新增] StreamableHTTP 无状态适配、JSON-RPC 错误、路由构建
│   │   └── mcpRegistry.js                        # [新增] 自动扫描 src/api/mcp/、冲突校验、模块路由与聚合网关构建
│   ├── api/
│   │   ├── index.js                              # [修改] startServer() 自动加载 MCP 模块并注册路由到 apiServer
│   │   ├── filters/allowHostsFilter.js           # [修改] 复用 hostMatchUtil.js（保持行为 100% 不变）
│   │   ├── mcp/
│   │   │   └── todoMcp.js                        # [新增] Magic Book Todo 的 defineMcpModule 声明（替代原 todoMcpApi.js）
│   │   └── routes/
│   │       ├── account/apiTokenApi.js            # [修改] 透传 clientId 校验可签发 Scope；新增 /account/api-token/scopes
│   │       └── magicBook/todoMcpApi.js           # [删除] 职责完全由 src/api/mcp/todoMcp.js + core/mcp 承接
│   └── modules/
│       ├── account/
│       │   ├── constants/apiTokenConst.js        # [修改] 升级为带分组/implies/allowedClients 的 Scope 注册表
│       │   └── service/apiTokenService.js        # [修改] normalizeScopes 通用化 + listAvailableScopes(clientId)
│       └── magicBook/
│           └── service/todoMcpService.js         # [修改] 移除 createTodoMcpServer（保留纯领域编排函数，职责单一）
└── test/
    ├── mcpFramework.test.js                      # [新增] 通用 MCP 底座、聚合网关、CIDR 隔离、Scope 过滤与冲突检测单测
    └── magicBookTodoMcp.test.js                  # [修改] 适配新注册加载方式，完整回归既有端到端测试
```

---

## 八、新模块接入示例（验证抽象易用性）

完成底座改造后，任意业务模块（以未来接入内网运维型 `schedule` 为例）只需新建一个文件 `src/api/mcp/scheduleMcp.js`，**无需手写一行 HTTP、Transport、鉴权或错误兜底代码**：

```js
import { z } from 'zod';
import { defineMcpModule } from '#utils/defineUtil.js';
import { allowLanCIDR } from '#constants/allowHostsConst.js';
import { API_TOKEN_SCOPES } from '#modules/account/constants/apiTokenConst.js';
import { getScheduleSnapshots, emitJob } from '#jobs/scheduleDispatcher.js';

export default defineMcpModule({
    name: 'node-server-schedule',
    endpoint: 'schedule',          // 自动挂载 /mcp/schedule，并按权限参与 /mcp 聚合
    allowCIDR: allowLanCIDR,       // 独立端点与聚合网关均自动执行内网 CIDR 限制
    tools: [
        {
            name: 'list_jobs',
            description: 'Get snapshots and execution metrics of all scheduled jobs.',
            scopes: [API_TOKEN_SCOPES.SCHEDULE_READ],
            handler: () => getScheduleSnapshots()
        },
        {
            name: 'trigger_job',
            description: 'Manually trigger a scheduled job by name.',
            scopes: [API_TOKEN_SCOPES.SCHEDULE_WRITE],
            inputSchema: { job_name: z.string().min(1) },
            handler: ({ job_name }) => emitJob(job_name)
        }
    ]
});
```

---

## 九、分阶段实施计划与验证 Checklist

### Phase 1: 通用辅助与 PAT Scope 注册表升级
- [x] **1.1** 抽离 `src/common/utils/hostMatchUtil.js`，并让 [`allowHostsFilter.js`](../src/api/filters/allowHostsFilter.js) 复用之（保持既有 Host/CIDR 行为不变，兼容纯 IP 与 CIDR 匹配）。
- [x] **1.2** 改造 [`apiTokenConst.js`](../src/modules/account/constants/apiTokenConst.js) 为 `API_TOKEN_SCOPE_DEFINITIONS` 注册表，升级 [`apiTokenService.js`](../src/modules/account/service/apiTokenService.js) 支持通用 `implies` 展开与 `clientId` 可签发校验。
- [x] **1.3** 更新 [`apiTokenApi.js`](../src/api/routes/account/apiTokenApi.js)：`/create` 传入 `clientId` 校验，新增 `/account/api-token/scopes` 元数据接口。
- [x] **1.4** 新增 `types/mcpTypes.d.ts`，并在 [`defineUtil.js`](../src/common/utils/defineUtil.js) 中新增 `defineMcpModule`。

### Phase 2: 核心 MCP 底座与聚合网关实现 (`src/core/mcp/`)
- [x] **2.1** 实现 `src/core/mcp/mcpAuth.js`（Bearer 解析、PAT 策略、OAuth 扩展口、自定义 `authenticate`、`accessGuard`）。
- [x] **2.2** 实现 `src/core/mcp/mcpServerFactory.js`（Tools / Resources / Prompts 统一注册、`hideUnauthorized` 过滤、运行期 Scope 二次守卫、`__throwMessage` vs 未知异常脱敏、审计日志与耗时记录、空能力列表声明兼容）。
- [x] **2.3** 实现 `src/core/mcp/mcpHttpAdapter.js`（Streamable HTTP 无状态适配、JSON-RPC 错误响应、405 方法校验、`res.on('close')` 回收、`buildMcpRouteConfig`）。
- [x] **2.4** 实现 `src/core/mcp/mcpRegistry.js`（自动扫描 `src/api/mcp/`、`mcp.disabled` 过滤、启动期重名/端点冲突校验、生成独立端点路由与 `/mcp` 聚合网关路由）。

### Phase 3: 框架集成与 `magicBook` 无缝迁移
- [x] **3.1** 新建 `src/api/mcp/todoMcp.js`（完整迁移 6 个 Todo Tool，保持 `/mcp/todo` 工具名与入参/出参契约 100% 不变）。
- [x] **3.2** 精简 [`todoMcpService.js`](../src/modules/magicBook/service/todoMcpService.js) 移除 `createTodoMcpServer`，删除旧路由 `src/api/routes/magicBook/todoMcpApi.js`。
- [x] **3.3** 在 [`src/api/index.js`](../src/api/index.js) 的 `startServer()` 中接入 `loadMcpModules()` 与 `buildMcpApiMappings()`。
- [x] **3.4** 更新 [`resource/application-main.yaml`](../resource/application-main.yaml) 新增 `mcp` 配置段，并将 `tokenBucket.needToken` 调整为 `/mcp/*`。

### Phase 4: 语法校验与隔离自动化测试
- [x] **4.1** 对所有新增与修改文件执行 `node --check` 语法校验。
- [x] **4.2** 编写并运行 `test/mcpFramework.test.js`（隔离环境验证）：
  - [x] 验证 `mcpRegistry` 静态冲突校验（重复 `endpoint`、聚合网关重名 Tool 阻断）；
  - [x] 验证 `mcp.disabled` 配置与模块 `disabled: true` 生效；
  - [x] 验证聚合网关 `/mcp` 多模块聚合、命名空间前缀（`todo_list_tabs` 等）与 `gatewayName` 覆盖；
  - [x] 验证聚合网关按 Token `scopes` 动态隐藏无权工具 + 运行期二次校验；
  - [x] 验证聚合网关对 `allowCIDR` 模块与 `includeInGateway: false` 模块的隔离效果；
  - [x] 验证 `Resources` 与 `Prompts` 注册调用及未知异常脱敏兜底（不泄露原始 `Error.message`）；
  - [x] 验证 `apiTokenService` 的通用 `implies` 展开与 `allowedClients` 签发拦截。
- [x] **4.3** 适配并运行既有 [`test/magicBookTodoMcp.test.js`](../test/magicBookTodoMcp.test.js)，确认 `/mcp/todo` 独立端点、`/mcp` 聚合网关与 PAT 全链路 100% 回归通过。
- [x] **4.4** 启动本地 `node-server` 并使用标准 MCP 客户端分别连接 `/mcp/todo` 与 `/mcp` 聚合网关实测联调（已通过 Antigravity MCP 客户端实测验证 `/mcp/todo` 的 `list_tabs` 与 `/mcp` 聚合网关的 `todo_list_tabs`）。
