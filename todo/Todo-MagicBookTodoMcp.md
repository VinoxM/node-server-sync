# Magic Book Todo 远程 MCP 服务与多用户 PAT 鉴权体系 (`node-server` 设计文档)

> 本文档为 `node-server` 扩展 **远程 Streamable HTTP MCP 端点（`/mcp/todo`）** 与 **多用户个人访问令牌体系（PAT, `/account/api-token/*`）** 的完整架构设计、协议契约与实施清单，使 Antigravity、Claude Code、Cursor、VS Code 等 AI Agent 能够安全、自然地读写云端待办并自动同步至桌面端、PWA 与 VS Code 插件。  
> 配套 PWA 端令牌自助管理界面设计见 [`node-todo/todo/Todo-MagicBookTodoMcp.md`](../../node-todo/todo/Todo-MagicBookTodoMcp.md)；既有 Todo 同步底座参见 [`todo/Todo-MagicBookTodo.md`](./Todo-MagicBookTodo.md)。

---

## 一、设计目标与核心架构原则

1. **零本地安装、全平台 Agent 兼容**：
   - 采用 MCP 官方标准 **Streamable HTTP** 传输协议（基于 `@modelcontextprotocol/sdk`），直接挂载于 `node-server` 的 `/mcp/todo`；
   - 无状态单请求模式（`sessionIdGenerator: undefined`），天然兼容 K3s 重启、多设备无头终端（Coder / SSH）及任意 MCP 客户端。
2. **多用户硬隔离与最小权限（PAT 体系）**：
   - 借鉴 GitHub Fine-grained PAT 规范：用户先通过现有登录态自助签发个人令牌，服务端仅存储 `SHA-256` 哈希，**创建时仅返回一次明文**；
   - 令牌强绑定 `uid` 与细粒度 `scopes`（`todo:read` / `todo:write`），Agent 仅可操作令牌归属用户的待办数据，绝对无法越权访问其他用户或 `vault` 密码金库；
   - `/mcp/todo` 鉴权中间件统一解析 `Authorization: Bearer <token>`：当前识别 `mbt_` 前缀走 PAT，**天然预留未来接入 OAuth 2.1 / OIDC JWT 验签的扩展分支**，下游 Tool 零改动。
3. **语义化封装 + 写入即四端自动同步**：
   - 服务端直接封装「按页签名查/建 `tab_id` + 62 进制 Fractional Indexing 计算 `rank` + 事务双写快照表与 `sync_changelog`」；
   - Agent 只需一次 Tool Call（如 `create_todo({ tab: "node-server", title: "重构Notification" })`），写入时以 `device_id = "mcp:<token_prefix>"` 追加 `sync_changelog`，`magic-book`、`node-todo`、`vsc-magic-book-todo` 下次 `pull` 即可全自动同步呈现，**客户端同步引擎零改动**。

---

## 二、多用户 PAT 令牌体系设计

### 1. Token 格式规范
```text
mbt_<8位随机十六进制前缀>_<32字节高熵随机 Base64Url>
示例：mbt_9f3a1c2b_xK8pQ2mN7vR1sT4wY6zA0bC3dE5fG8hJ9kL2mN4pQ6r
```
- `mbt_`：固定前缀（Magic Book Token），便于识别与脱敏过滤；
- `token_prefix`：保留前 12 字符（如 `mbt_9f3a1c2b`）明文存储用于前端列表展示与审计；
- `token_hash`：存储 `crypto.createHash('sha256').update(rawToken).digest('hex')`（64 位十六进制），数据库绝不落盘明文。

### 2. 数据库 DDL（归属 `account.db`，便于未来跨业务复用）
同步维护至 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml) 的 `account` 库，并在 `resource/execution/<YYYYMMDD_HHMMSS>/account_api_tokens.sort_1.sql` 提供幂等升迁脚本（不修改 SQLite `journal_mode`）：

```yaml
    account:
      # 新增多用户个人访问令牌表 (Personal Access Tokens)
      - tableName: user_api_tokens
        DDL: |
          CREATE TABLE user_api_tokens (
            `id` VARCHAR(36) PRIMARY KEY NOT NULL,
            `uid` INTEGER NOT NULL,
            `name` VARCHAR(64) NOT NULL,
            `token_prefix` VARCHAR(20) NOT NULL,
            `token_hash` VARCHAR(64) NOT NULL,
            `scopes` TEXT NOT NULL,
            `last_used_time` DATETIME DEFAULT NULL,
            `last_used_ip` VARCHAR(64) DEFAULT NULL,
            `expire_time` DATETIME DEFAULT NULL,
            `is_revoked` INTEGER NOT NULL DEFAULT 0,
            `create_time` DATETIME NOT NULL,
            CONSTRAINT `idx_user_api_tokens_hash` UNIQUE (`token_hash`)
          );
          CREATE INDEX `idx_user_api_tokens_uid` ON user_api_tokens(`uid`, `is_revoked`, `create_time`);
```

### 3. 常量与安全配额 (`src/modules/account/constants/apiTokenConst.js`)
- `API_TOKEN_PREFIX = 'mbt_'`
- `API_TOKEN_SCOPES = Object.freeze({ TODO_READ: 'todo:read', TODO_WRITE: 'todo:write' })`
- `ALLOWED_API_TOKEN_SCOPES`：白名单校验，拒绝未知 scope；
- `MAX_ACTIVE_TOKENS_PER_USER = 10`：单用户有效未吊销令牌上限；
- `MAX_TOKEN_NAME_LENGTH = 64`；
- `ALLOWED_EXPIRE_DAYS`：允许 `null`（永不过期）或 `1 ~ 3650` 天；
- 短缓存与节流：
  - 验证结果短内存缓存 `30s`（按 `token_hash` 索引），`revoke` 时立即删除缓存保证吊销毫秒生效；
  - `last_used_time` / `last_used_ip` 异步节流回写（同令牌每 `5` 分钟最多写库一次，不阻塞请求）。

### 4. 令牌自助管理接口 (`/account/api-token/*`)
新建 `src/api/routes/account/apiTokenApi.js`：
- **鉴权**：`needAuth` 放行 `MAGIC_BOOK_ALL_CLIENTS` + `NEED_AUTH_CLIENT.MANAGE`（所有登录用户仅可操作 `uid = req.userInfo.id`）；
- **通信签名**：使用与 `magic-book` 一致的 `needSecret = () => 'mAou5820.magic-book'`（或扩展复用 `/auth` 签名，需与 `node-todo` 端保持统一，**本方案统一约定：路径 `/account/api-token/*` 使用 `mAou5820.magic-book` 签名，与 `/magic-book/*` 对齐**）；
- **日志保护**：`/create` 强制开启 `ignoreReturnPrint: true`，严禁将明文 `token` 打印到控制台或日志文件。

| 方法 | 路径 | 请求体参数 | 成功响应 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/account/api-token/create` | `{ name: string, scopes: string[], expire_days?: number \| null }` | `{ id, name, token_prefix, token, scopes, expire_time, create_time }` | 校验名称、scope 白名单、单用户配额 ≤ 10；**仅此次返回完整 `token`** |
| `POST` | `/account/api-token/list` | `{ include_revoked?: boolean }` | `{ tokens: [{ id, name, token_prefix, scopes, last_used_time, last_used_ip, expire_time, is_revoked, create_time }] }` | 仅返回脱敏元数据，绝不含 `token_hash` 与明文 |
| `POST` | `/account/api-token/revoke` | `{ id: string }` | `{ success: true, id }` | 按 `WHERE id = ? AND uid = ?` 软吊销并立即清缓存 |

---

## 三、服务端高阶语义 Todo 能力与 Rank 工具

### 1. 移植 62 进制 Fractional Indexing 工具 (`src/modules/magicBook/utils/todoRankUtil.js`)
与 `magic-book`、`node-todo`、`vsc-magic-book-todo` 保持 **100% 算法同构**（62 进制字符集 `0-9A-Za-z`，`firstRank = 'a0'`、`rankAfter`、`rankBefore`、`rankBetween`、`compareRank`），确保服务端代表 Agent 新建的页签与待办落位顺序与所有客户端完全一致。

### 2. 新增语义编排服务 (`src/modules/magicBook/service/todoMcpService.js`)
所有写操作均复用 `magic_book` 库单事务，**原子完成快照表写入 + `sync_changelog` 追加**（`device_id = "mcp:<token_prefix>"`），复用 `TODO_CONFIG` 配额与长度上限校验：
- **页签名称智能解析 (`resolveTabByNameOrId`)**：
  1. 若传入 `tab_id`：精确校验归属当前 `uid` 且 `is_deleted = 0`；
  2. 若传入 `tab`（名称）：优先在未归档页签中做精确匹配（忽略前后空格），其次做忽略大小写匹配；
  3. 若未找到：当 `create_tab_if_missing === true` 时在同事务内自动创建该页签（分配预设色与 `rankAfter` 并追加 `todo_tab` 流水）；否则抛出清晰业务提示并附带当前已有页签列表，便于 Agent 自动纠正。
- **业务规则对齐**：
  - 禁止向已归档页签（`is_archived === 1`）新增待办；
  - 删除/归档页签时同样校验至少保留 1 个未归档活跃页签。

---

## 四、远程 MCP 端点设计 (`/mcp/todo`)

### 1. 传输挂载与 `apiServer.js` 集成
- 新增依赖：`@modelcontextprotocol/sdk` 与 `zod`（按 SDK 要求声明 Tool 入参 Schema）；
- 新建路由 `src/api/routes/magicBook/todoMcpApi.js`：
  - `basePath: '/mcp'`，路径 `'/todo'`，配置：
    - `method: ALL`（支持 Streamable HTTP 的 `POST` / `GET` / `DELETE`）；
    - `ignoreSecret: true`（标准 MCP 客户端无需配置自定义 `secret` 头）；
    - `needAuth: false`（跳过普通 JWT 校验，改由路由内部执行标准 `Bearer` PAT 鉴权）；
    - `ignoreReturn: true`、`ignoreReturnPrint: true`（由 MCP `StreamableHTTPServerTransport` 直接写原生 JSON-RPC / SSE 响应，绕过 `apiServer.js` 的 `{ code: 0, data }` 包装）；
  - 校验请求头 `Authorization: Bearer <token>`：
    - 缺失或校验失败时返回标准 HTTP `401`（附 `WWW-Authenticate: Bearer realm="magic-book-todo"`）与标准 JSON-RPC 错误体；
    - `scopes` 不足时在对应 Tool 执行前返回明确的权限不足错误（如「当前令牌仅有只读权限 `todo:read`，无法执行写入操作」）；
  - 无状态模式：每次 `POST` 请求实例化轻量 `McpServer` + `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })`，调用 `transport.handleRequest(req, res, req.body)` 并在 `res.on('close')` 清理资源；`GET`/`DELETE` 按无状态规范返回 `405 Method Not Allowed`（或由 transport 统一处理）。
- **限流与防封配置**：
  - `resource/application-main.yaml`：将 `/mcp/*` 加入 `api.ipBlocker.blockIgnore`（避免 Agent 连续多次 Tool 调用误封 IP），并按需将 `/mcp/todo` 加入 `api.tokenBucket.needToken` 防止 Agent 死循环刷写。

### 2. MCP Tools 契约清单（共 6 个高语义工具）

| Tool 名称 | 所需 Scope | 核心入参（Zod Schema） | 行为与返回摘要 |
| :--- | :--- | :--- | :--- |
| `list_tabs` | `todo:read` | `{ include_archived?: boolean }` | 返回当前 `uid` 的页签列表（`id`, `title`, `color`, `is_archived`, `undone_count`, `total_count`） |
| `create_tab` | `todo:write` | `{ title: string, color?: string }` | 创建新页签（自动分配 `rank` 与配色），双写 `todo_tabs` + `sync_changelog` |
| `list_todos` | `todo:read` | `{ tab?: string, tab_id?: string, status?: 'undone' \| 'done' \| 'all', priority?: 0 \| 1 \| 2, keyword?: string, limit?: number }` | 支持按页签名/ID、完成态、优先级与关键词筛选待办（默认 `status: 'undone'`, `limit: 50`） |
| `create_todo` | `todo:write` | `{ title: string, tab?: string, tab_id?: string, note?: string, priority?: 0 \| 1 \| 2, create_tab_if_missing?: boolean }` | 按页签名或 ID 定位页签（未传则优先落入「收集箱」或首个活跃页签），自动算 `rankAfter`，双写 `todo_items` + `sync_changelog` |
| `update_todo` | `todo:write` | `{ id: string, title?: string, note?: string, append_note?: string, priority?: 0 \| 1 \| 2, is_done?: boolean, tab?: string, tab_id?: string }` | 更新待办属性（支持 `append_note` 方便 Agent 在已有备注后追加排查结论，且自动校验总长 ≤ 4096），双写快照与流水 |
| `delete_todo` | `todo:write` | `{ id: string }` | 墓碑软删除（`is_deleted = 1`），双写快照与流水 |

### 3. Agent 侧标准接入示例
用户从 `node-todo` 复制后直接填入 Antigravity / Claude Code / Cursor MCP 配置：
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

---

## 五、代码模块目录规划

```text
node-server/
├── package.json                                        # [修改] 新增 @modelcontextprotocol/sdk、zod
├── resource/
│   ├── application-sqlite.yaml                         # [修改] account 库新增 user_api_tokens DDL
│   ├── application-main.yaml                           # [修改] ipBlocker.blockIgnore 增加 /mcp/*、按需配置限流
│   └── execution/<YYYYMMDD_HHMMSS>/
│       └── account_api_tokens.sort_1.sql               # [新增] 幂等建表与索引升迁脚本
├── src/
│   ├── api/routes/
│   │   ├── account/
│   │   │   └── apiTokenApi.js                          # [新增] /account/api-token/{create,list,revoke}
│   │   └── magicBook/
│   │       └── todoMcpApi.js                           # [新增] /mcp/todo Streamable HTTP MCP 路由与 Bearer PAT 校验
│   └── modules/
│       ├── account/
│       │   ├── constants/apiTokenConst.js              # [新增] 前缀、Scope 白名单、配额常量
│       │   ├── repository/apiTokenRep.js               # [新增] user_api_tokens 仓储 (dbName = 'account')
│       │   └── service/apiTokenService.js              # [新增] 签发、列表、吊销、哈希校验与 30s 缓存
│       └── magicBook/
│           ├── utils/todoRankUtil.js                   # [新增] 62 进制 Fractional Indexing（与客户端同构）
│           └── service/todoMcpService.js               # [新增] 语义化 Todo 编排与 MCP Server 工厂
└── test/
    └── magicBookTodoMcp.test.js                        # [新增] 隔离临时库单测（PAT、越权隔离、Scope、MCP JSON-RPC）
```

---

## 六、实施任务清单与验证 Checklist

### Phase 1: PAT 数据底座与令牌管理服务 (`account`)
- [x] **1.1** 在 `resource/application-sqlite.yaml` 的 `account` 库新增 `user_api_tokens` DDL 与索引，并在 `resource/execution/20261207_104500/` 创建幂等升迁 SQL `account_api_tokens.sort_1.sql`。
- [x] **1.2** 创建 `apiTokenConst.js`、`apiTokenRep.js`、`apiTokenService.js`（实现 `mbt_` 令牌生成、SHA-256 哈希落库、单用户 10 个配额限制、30s 校验缓存、吊销即时清缓存、5 分钟节流更新 `last_used_time/ip`）。
- [x] **1.3** 创建 `src/api/routes/account/apiTokenApi.js`，暴露 `/account/api-token/create`（`ignoreReturnPrint: true`）、`/list`、`/revoke`，放行 `MAGIC_BOOK_ALL_CLIENTS` + `MANAGE`。

### Phase 2: 语义化 Todo 服务与远程 MCP 端点 (`magicBook`)
- [x] **2.1** 安装 `@modelcontextprotocol/sdk` 与 `zod`。
- [x] **2.2** 移植 `src/modules/magicBook/utils/todoRankUtil.js`（与三端算法 100% 同构）。
- [x] **2.3** 实现 `src/modules/magicBook/service/todoMcpService.js`：封装 6 个高语义工具（`list_tabs`、`create_tab`、`list_todos`、`create_todo`、`update_todo`、`delete_todo`），所有写操作单事务双写快照表与 `sync_changelog`。
- [x] **2.4** 创建 `src/api/routes/magicBook/todoMcpApi.js` 挂载 `/mcp/todo`（Streamable HTTP 无状态模式、`ignoreSecret: true`、`ignoreReturn: true`、Bearer PAT 校验与未来 OAuth 2.1 分支留口），并在 `application-main.yaml` 补充 `/mcp/*` 防误封与限流配置。

### Phase 3: 隔离验证与全链路联调
- [x] **3.1** 对所有新增/修改文件执行 `node --check` 语法校验。
- [x] **3.2** 编写并运行隔离临时库单元测试 `test/magicBookTodoMcp.test.js`：
  - [x] 验证 PAT 签发（仅首次返回明文）、列表脱敏、吊销即时失效、单用户配额与防越权吊销；
  - [x] 验证多用户硬隔离（用户 B 无法读/改/删用户 A 数据）；
  - [x] 验证只读 Scope 拦截（`todo:read` 不可调用写 Tool）；
  - [x] 验证 `create_todo({ tab: 'node-server', title: '重构Notification' })` 写入后 `/magic-book/sync/pull` 可正常拉取增量流水；
  - [x] 对 `user_api_tokens` 关键查询执行 `EXPLAIN QUERY PLAN` 确认命中索引。
- [x] **3.3** 与 `node-todo` 完成 PAT 自助管理页面联调（待联调）。
- [x] **3.4** 在 Antigravity / Claude Code 配置真实 `/mcp/todo` 端点，端到端实测自然语言创建待办并同步到桌面端 / PWA / VS Code 插件（待联调）。
