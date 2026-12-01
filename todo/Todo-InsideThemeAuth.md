# 私密主题 (`inside=1`) 非登录请求拦截与条件鉴权增强 (node-server 设计文档)

> 本文档记录 `node-server` 在 `authorizationFilter` 上扩展通用条件鉴权能力（`when` / `verify` + 不可变上下文），并对媒体模块所有私密主题（`inside=1`）请求及按 `videoId` 直查私密视频接口实施非登录拦截的设计方案。  
> 配套前端改造设计见 `node-media/todo/Todo-InsideThemeAuth.md` 与 `node-manage/todo/Todo-InsideThemeAuth.md`。

---

## 一、设计原则与核心架构

1. **框架层零业务耦合**：
   - 不在全局 [authorizationFilter.js](file:///home/coder/workspace/.gitea/node-server/src/api/filters/authorizationFilter.js) 中写死媒体模块专属的 `inside` 请求头逻辑；
   - 改为在 `needAuth` 配置对象上扩展通用的**鉴权前条件断言 `when(ctx)`** 与**鉴权后权限校验 `verify(ctx)`**，传参为浅拷贝冻结的不可变上下文对象，防止误篡改 `req` 且在类型层屏蔽尚未解析的 `req.body`。
2. **两阶段职责清晰**：
   - **第一阶段 `when(ctx)`（鉴权前）**：决定当前请求是否必须登录，接收 `ApiAuthRequestContext`（不含 `userInfo`，避免条件不满足时白查 Redis Token）；返回 `false` 时直接跳过鉴权放行。
   - **第二阶段 `verify(ctx)`（鉴权后，可选）**：在 `decodeAuthorization(req)` 校验通过且客户端白名单匹配后执行，接收 `ApiAuthVerifyContext`（含只读 `userInfo`），返回 `false` 时拒绝并返回 `401`。
3. **两层纵深防御（不影响游客访问普通视频）**：
   - **入口层（Header 级）**：带 `inside: 1` 的列表/分类/作者/标签/角标/播单查询请求由 `authorizationFilter` 统一在 `-79` 拦截，未登录或客户端不匹配直接返回 `401 Permission denied.`；`inside: 0` 普通主题照常免登录放行。
   - **资源层（`videoId` 级）**：`/getVideoDetail`、`/getSources`、`/getBarrage`、`/getVideoPlaylists`、`/media/manage/playlist/getByVideo` 按 `videoId` 关联 `categories.type` 动态校验——仅当视频属于私密分类（`type = 1`）时要求登录态有效；普通分类（`type = 0`）直接放行，游客播放普通视频不受任何影响。
4. **多客户端共享接口兼容**：
   - `/media/display/*` 同时被 `node-media`（`client-media`）和 `node-manage`（`client-manage`）调用，放行白名单必须同时包含 `[NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE]`；
   - `/media/manage/playlist/*` 仅被管理后台调用，白名单为 `[NEED_AUTH_CLIENT.MANAGE]`。

---

## 二、类型定义与过滤器改造

### 1. 扩展类型声明 ([types/routeTypes.d.ts](file:///home/coder/workspace/.gitea/node-server/types/routeTypes.d.ts))

```ts
/** 鉴权前条件断言使用的不可变请求上下文（AUTHORIZATION 阶段 req.body 尚未解析） */
export interface ApiAuthRequestContext {
  readonly requestHeaders: Readonly<Record<string, string | string[] | undefined>>;
  readonly requestQuery: Readonly<Record<string, any>>;
  readonly requestParams: Readonly<Record<string, string>>;
}

/** 鉴权后二次校验使用的不可变上下文（包含已校验通过的用户载荷） */
export interface ApiAuthVerifyContext extends ApiAuthRequestContext {
  readonly userInfo: Readonly<UserInfo>;
}

export interface ApiNeedAuthConfig {
  /** 允许访问的客户端 ID 白名单（省略或空数组时不限制客户端类型） */
  clients?: Array<string>;
  /** 鉴权前条件断言：返回 false 时跳过鉴权，缺省默认执行鉴权 */
  when?: (ctx: ApiAuthRequestContext) => boolean;
  /** 鉴权后权限校验（可选）：返回 false 时拒绝并返回 401 */
  verify?: (ctx: ApiAuthVerifyContext) => boolean | Promise<boolean>;
}
```

### 2. 更新 [authorizationFilter.js](file:///home/coder/workspace/.gitea/node-server/src/api/filters/authorizationFilter.js)

- 新增辅助函数 `createAuthRequestContext(req)`（仅在配置了 `when` 或 `verify` 时构造，先浅拷贝再 `Object.freeze`，不冻结原 `req.headers` / `req.query` / `req.params`）：
  ```js
  const createAuthRequestContext = (req) => Object.freeze({
      requestHeaders: Object.freeze({ ...(req.headers ?? {}) }),
      requestQuery: Object.freeze({ ...(req.query ?? {}) }),
      requestParams: Object.freeze({ ...(req.params ?? {}) })
  });
  ```
- 完整向后兼容既有的 `needAuth: true` 与 `needAuth: { clients: [...] }`：
  - 若 `needAuth` 为对象且声明了 `when`，构造 `authReqCtx` 并判定 `Boolean(needAuth.when(authReqCtx))`，返回 `false` 直接 `resolve` 放行；
  - 满足鉴权条件时调用 `await decodeAuthorization(req)`，失败或不在 `clients` 白名单内抛 `401 Permission denied.`；
  - 若声明了 `verify`，构造 `Object.freeze({ ...authReqCtx, userInfo: Object.freeze({ ...userInfo }) })` 并执行 `await needAuth.verify(verifyCtx)`，返回 `false` 抛 `401 Permission denied.`；
  - 校验通过将 `userInfo` 挂载至 `req.userInfo`（后续回调再调 `decodeAuthorization(req)` 直接命中缓存，零重复查 Redis）。

---

## 三、媒体模块鉴权封装与路由清单

### 1. 仓储与辅助封装

- **[videosRep.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/repository/videosRep.js)**：
  - 新增 `selectCategoryTypeByVideoId(videoId)`：
    ```sql
    SELECT tc.type FROM videos tv
    INNER JOIN categories tc ON tc.id = tv.category_id
    WHERE tv.id = ?
    ```
- **[mediaCheckSupporter.js](file:///home/coder/workspace/.gitea/node-server/src/modules/media/supporter/mediaCheckSupporter.js)**：
  - 新增并导出 `needAuthWhenInside(clients)`：
    ```js
    export const needAuthWhenInside = (clients) => Object.freeze({
        clients,
        when: ({ requestHeaders }) => parseInt(requestHeaders['inside']) === 1
    });
    ```
  - 新增并导出 `ensureVideoAccess(req, videoId, allowedClients = [NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE])`：
    - 查询 `videosRep.selectCategoryTypeByVideoId(videoId)`；
    - 记录不存在或 `type !== MEDIA_CATEGORY_TYPE.INSIDE` 时直接放行；
    - `type === MEDIA_CATEGORY_TYPE.INSIDE` 时调用 `await decodeAuthorization(req)`，校验 `userInfo` 存在且 `allowedClients.includes(userInfo.clientId)`，不满足则抛出 `__throwMessage('Permission denied.', -401, 401)`。

### 2. 路由全量覆盖清单

#### A. `/media/display/*` ([mediaDisplayApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/mediaDisplayApi.js))
定义：`const needInsideAuth = needAuthWhenInside([NEED_AUTH_CLIENT.MEDIA, NEED_AUTH_CLIENT.MANAGE]);`

| 路由 | 校验方式 | 普通主题 / 普通视频（未登录） | 私密主题 / 私密视频（未登录） | 私密主题 / 私密视频（已登录） |
| :--- | :--- | :--- | :--- | :--- |
| `GET /getNewestCount` | `needAuth: needInsideAuth` + `preCheck: checkInsideSecret` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /searchVideos` | `needAuth: needInsideAuth` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /getCategories` | `needAuth: needInsideAuth` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /getAuthors` | `needAuth: needInsideAuth` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /getTags` | `needAuth: needInsideAuth` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /getVideoDetail` | `callback` 内 `await ensureVideoAccess(req, req.body.videoId)` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /getSources` | `callback` 内 `await ensureVideoAccess(req, req.body.videoId)` | 放行 | 401 拦截 | 放行（media / manage） |
| `POST /getBarrage` | `callback` 内 `await ensureVideoAccess(req, req.body.videoId)` | 放行 | 401 拦截 | 放行（media / manage） |
| `GET /getVideoPlaylists` | `callback` 内 `await ensureVideoAccess(req, req.query.videoId)` | 放行 | 401 拦截 | 放行（media / manage） |
| 收藏 & 播放历史接口（7 个） | 已有无条件 `needAuth` | 401 拦截 | 401 拦截 | 放行（media） |

#### B. `/media/manage/playlist/*` ([playlistManageApi.js](file:///home/coder/workspace/.gitea/node-server/src/api/routes/media/manage/playlistManageApi.js))
定义：`const needInsideAuth = needAuthWhenInside([NEED_AUTH_CLIENT.MANAGE]);`

| 路由 | 校验方式 | 说明 |
| :--- | :--- | :--- |
| `POST /getSearch` | `needAuth: needInsideAuth` | `inside=1` 须登录 `client-manage` |
| `POST /getByVideo` | `needAuth: needInsideAuth` + `callback` 内 `await ensureVideoAccess(req, req.body.videoId, [NEED_AUTH_CLIENT.MANAGE])` | 防止用 `inside=0` 越权查询私密视频所属播单 |
| 其余 10 个写/查接口 | 已有无条件 `needAuth` (`client-manage`) | 保持现状 |

---

## 四、实施清单 (Checklist)

- [x] **Step 1**：更新 `types/routeTypes.d.ts`，新增 `ApiAuthRequestContext`、`ApiAuthVerifyContext` 并扩展 `ApiNeedAuthConfig`。
- [x] **Step 2**：更新 `src/api/filters/authorizationFilter.js`，实现不可变上下文构造、`when` 条件鉴权与 `verify` 后置校验（兼容原有 `boolean` 与 `{ clients }` 用法）。
- [x] **Step 3**：更新 `src/modules/media/repository/videosRep.js`，新增 `selectCategoryTypeByVideoId(videoId)`。
- [x] **Step 4**：更新 `src/modules/media/supporter/mediaCheckSupporter.js`，新增并导出 `needAuthWhenInside(clients)` 与 `ensureVideoAccess(req, videoId, allowedClients)`。
- [x] **Step 5**：更新 `src/api/routes/media/mediaDisplayApi.js` 与 `src/api/routes/media/manage/playlistManageApi.js`，接入 `needInsideAuth` 与 `ensureVideoAccess`。
- [x] **Step 6**：验证：
  - [x] 所有改动文件通过 `node --check` 语法校验；
  - [x] 隔离单元测试验证：
    - [x] `authorizationFilter` 原有 `needAuth: true` / `{ clients }` 无回归；
    - [x] `when` 返回 `false`（`inside=0`）跳过鉴权且不修改原始 `req` 属性；上下文对象确实冻结不可变；
    - [x] `when` 返回 `true`（`inside=1`）时未登录拦截 401、非法客户端拦截 401、`client-media` / `client-manage` 合法登录放行并注入 `req.userInfo`；
    - [x] `verify` 返回 `false` 时拦截 401，返回 `true` 时放行；
    - [x] `ensureVideoAccess` 对普通分类视频未登录放行、对私密分类视频未登录拦截 401、已登录放行、不存在视频放行。
