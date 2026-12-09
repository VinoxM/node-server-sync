# 用户头像存储、上传与全端分发设计待办 (`node-server`)

> **文档状态**：核心代码与自动化测试已完成（待人工实机联调与 K3s 上线验证；原内容抽离自 [`Todo-MagicBook.md`](./Todo-MagicBook.md) 第六章）。  
> **已拍板范围与选型**：
> 1. **功能范围**：本期**仅做用户头像**（展示昵称 `nickname` / `displayName` 已在 [`Todo-AccountLifecycleAndProfile.md`](./Todo-AccountLifecycleAndProfile.md) 上线，不新建重叠的 `user_profile` 表，不新增 `bio` / `email` 等冗余字段）；
> 2. **存储介质**：采用 **MinIO 对象存储**（复用现有 `minio-media` 实例，新增/自动确保 `avatar` 桶，经由 `node-server` 静态代理对外提供强缓存读取）；
> 3. **上传协议**：**修复底层 `multipartUtil.js` 与 `requestBodyFilter.js` 后走标准 `multipart/form-data`**，前端 Canvas 裁切归一化为 `256×256` WebP，后端零 `sharp` 纯 JS 强校验；
> 4. **首期联动前端**：先打通 **`node-account`**（上传/裁切/移除）+ **`node-manage`**（登录侧边栏与用户列表展示），其余消费端（`magic-book` / `node-todo` / `node-anime` / `node-media` / `vsc-magic-book-todo`）后续零破坏平滑接入。
>
> **关联前端设计待办**：
> - [`node-account/todo/Todo-UserAvatar.md`](../../node-account/todo/Todo-UserAvatar.md)
> - [`node-manage/todo/Todo-UserAvatar.md`](../../node-manage/todo/Todo-UserAvatar.md)

---

## 一、旧方案可行性评估摘要（为何不照搬原 Phase 6）

原方案（完整归档见**附录**）编写于早期 `magic-book` 同步阶段，对照当前各仓库代码与 K3s 部署现状，直接实施存在以下 6 类冲突与隐患：

| 维度 | 旧方案设计 | 当前仓库与部署现状 | 修正决策 |
| :--- | :--- | :--- | :--- |
| **1. 数据模型** | 新建 `user_profile` 表存 `nickname` / `avatar` / `email` / `phone` / `gender` / `bio` / `extra` | `auth_user` 已直接落地 `nickname`、`status`、`disabled_at` 并深度耦合 `rbacService` 30s 缓存；其余扩展字段无前端消费场景 | **不建 `user_profile`**，仅在 `auth_user` 轻量追加头像元数据列，消除 `nickname` 双源真相 |
| **2. 路由与写边界** | `/account/profile/*`、`/account/avatar/upload`，不限客户端 | 账号写入口已收口至 `/auth/account/*`，仅允许 `node-account`（`client-account`）写入，全端通过 `/auth/checkAuth` 只读消费 | 收口至 `POST /auth/account/avatar` 与 `/delete`（限定 `NEED_AUTH_CLIENT.ACCOUNT` + `mAou5820.authorization`） |
| **3. `sharp` 原生依赖** | 服务端引入 `sharp`（`libvips`）做大图转码 | [`Dockerfile`](../Dockerfile) 仅 `FROM node-server-base:latest` + `COPY . .`，[`.drone.yaml`](../.drone.yaml) 不跑 `npm install`，加原生库必须重建基础镜像并增加容器内存风险 | **零 `sharp`**：由 `node-account` 前端 Canvas 裁切输出 `256×256` WebP，后端纯 JS 校验魔数与分辨率 |
| **4. Multipart 解析** | 直接声明 `multipart/form-data`、限制 5MB | 全局 `api.requestBodyLimit` 为 2MB；[`requestBodyFilter.js`](../src/api/filters/requestBodyFilter.js) 提取 boundary 脆弱、[`multipartUtil.js`](../src/common/utils/multipartUtil.js) 未剥离 part 末尾 `\r\n` 且未经生产验证 | **先彻底修复 `multipartUtil.js` 与 `requestBodyFilter.js` 并补齐单测**，路由显式声明 `acceptType: TYPE_MULTIPART` 与 `bodyLimit` |
| **5. MinIO 建桶与读取** | 仅写 MinIO `avatar/{uid}/{ts}.webp`，未设计全端读链路 | [`extra-config.yaml`](../../k3s-deployments/node-server/extra-config.yaml) `matcher` 未覆盖 `avatar`；[`minioClient.js`](../src/core/instance/minioClient.js) 无自动建桶能力且 `#clientReady` 存在判空缺陷；缺静态代理接口 | 补齐 `putObject` 捕获 `NoSuchBucket` 懒建桶重试、`#clientReady` 修复与 `matcher` 配置；新增 `GET /auth/avatar/:uid` 强缓存代理端点（参考 [`animeImagesApi.js`](../src/api/routes/anime/animeImagesApi.js)） |
| **6. 兜底与硬删除** | 回退 `cravatar.cn` 外链；未提硬删除清理 | 无邮箱体系且外链影响内网/Electron/VS Code CSP；各端已有 `displayName` 首字母占位；`deleteUserByAdmin` 需防孤儿文件 | 统一回退各端现有首字母占位头像；`deleteUserByAdmin` 级联幂等删除 MinIO 头像对象 |

---

## 二、最终实施方案（`node-server`）

### 1. 数据库结构扩展与幂等迁移（`account` 库）

在 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml) 的 `account.auth_user` 表 DDL 中仅追加 **1 个轻量列**（不改变主键、不拆表、0 次额外 JOIN、零字段冗余）：

```sql
-- 目标新增列（auth_user）
`avatar_minio_link` VARCHAR(255) DEFAULT NULL
```

- **字段与派生规则**：
  - `avatar_minio_link`：MinIO 内部对象路径，格式如 `/avatar/1/a1b2c3d4e5f67890.webp`（`NULL` 表示未设置自定义头像）；
  - 单独持久化真实路径而非运行时拼接，既可避免后续调整 `bucket` 或路径前缀导致历史头像 404 / 旧文件删不掉，也对齐现有 `rss_episode.minio_link` / `bangumi_images.minio_link` 规范（未来可直接接入 `statistics.scanOptions`）；
  - **`avatarVersion` 与 `avatarMime` 由纯函数直接从 `avatar_minio_link` 派生（不冗余存列）**：
    - `avatarVersion`：取文件名主体（如 `a1b2c3d4e5f67890`，上传时由 `sha256(buffer).slice(0, 12)` + 4 位随机 hex 生成，每次更换头像均生成新版本码并异步删除旧 MinIO 对象）；
    - `avatarMime`：按扩展名白名单映射（`.webp` → `image/webp`、`.png` → `image/png`、`.jpg` → `image/jpeg`），代理流式输出时以 `stat.metaData['content-type']` 兜底；
    - `avatarUrl`：有 `avatarVersion` 时派生相对路径 `/auth/avatar/${uid}?v=${avatarVersion}`，否则为 `null`。
- **迁移脚本**：新增 `resource/execution/<timestamp>/account_auth_user_add_avatar.sort_1.sql`，执行 `ALTER TABLE auth_user ADD COLUMN \`avatar_minio_link\` VARCHAR(255) DEFAULT NULL;`（并确保 `application-sqlite.yaml` 同步更新，保证新旧库一致）。

### 2. 修复底层 `multipart/form-data` 解析链

1. **[`src/api/filters/requestBodyFilter.js`](../src/api/filters/requestBodyFilter.js)**：
   - 改为直接使用 `contentTypeParse(req.headers['content-type']).parameters?.boundary` 获取标准 `boundary`（自动兼容 `boundary="----..."` 引号包裹及额外参数，替代原有脆弱的 `.split('boundary=')[1]`）；
   - 当 `boundary` 缺失或为空时返回 `400 Invalid multipart boundary`。
2. **[`src/common/utils/multipartUtil.js`](../src/common/utils/multipartUtil.js)**：
   - 弃用 `buffer.toString('binary').split(...)` 字符串拆分方式，改用**纯 `Buffer.indexOf` 按字节边界精确切片**；
   - 严格剥离每个 part 内容末尾紧邻下个 `--boundary` 前的 `\r\n`（彻底消除文件末尾多 2 字节的问题）；
   - 正确解析 `Content-Disposition` 中的 `name` 与 `filename`（兼容普通字段 UTF-8 解码与文件二进制 `Buffer` 无损提取）；
   - 忽略尾分隔符 `--` 之后的 epilogue 字节。
3. **单元测试保障**：新增隔离测试，验证任意包含 `\r\n`、`\x00`、二进制图片头尾字节的 Multipart 载荷解析后与原始 `Buffer` 逐字节相等（`Buffer.equals === true`），同时覆盖带引号 boundary 与多字段混合提交。

### 3. 零 `sharp` 图像二进制安全校验（`src/common/utils/imageHeaderUtil.js`）

上传入口为现代浏览器前端 `node-account`，由前端 Canvas 统一裁切并压缩为 `256×256` WebP（降级 PNG），服务端零原生依赖执行严格防伪校验：

- **体积防线**：
  - 路由 `bodyLimit` 设为 `512 * 1024`（512KB，兜底覆盖 Multipart 头开销）；
  - 文件本体 `file.data.length` 强制要求 `1 <= size <= 256 * 1024`（256KB），超限返回 `400` / `413`。
- **真实魔数检测（不信任客户端 `mimetype` 与后缀名）**：
  - `image/webp`：`0..3 === 'RIFF'` 且 `8..11 === 'WEBP'` → 扩展名 `.webp`；
  - `image/png`：`89 50 4E 47 0D 0A 1A 0A` → 扩展名 `.png`；
  - `image/jpeg`：`FF D8 FF` → 扩展名 `.jpg`；
  - **其余一切格式（含 SVG / GIF / HTML / 文本伪装）一律拒绝并返回 `400 Unsupported image format.`**。
- **纯 JS 解析宽高头**：
  - WebP：支持解析 `VP8 `（有损）、`VP8L`（无损）、`VP8X`（扩展头）三种 chunk 的 `width` / `height`；
  - PNG：读取 `IHDR`（偏移 16..23）大端 32 位宽高；
  - JPEG：遍历 `SOF0`~`SOF3` / `SOF5`~`SOF7` / `SOF9`~`SOF11` / `SOF13`~`SOF15` 帧头提取宽高；
  - 强制约束 `16 <= width <= 512` 且 `16 <= height <= 512`，防畸形炸弹图。

### 4. MinIO 存储加固与配置补齐

1. **[`src/core/instance/minioClient.js`](../src/core/instance/minioClient.js) 加固**：
   - 修复 `#clientReady(label)` 判空漏洞：`return Boolean(this.#client.get(label));`（原 `!== null` 在 key 缺失返回 `undefined` 时误判为 `true`）；
   - `putObject` 支持可选参数 `autoCreateBucket = false`（或按需开启的懒建桶重试策略，**零进程内内存缓存状态**）：正常路径直接执行 `putObject`（0 次额外 RPC）；仅当捕获 `NoSuchBucket` 异常时调用 `makeBucket(bucket)`（忽略并发建桶导致的 `BucketAlreadyOwnedByYou`）并重试一次 `putObject`，兼顾零状态、零缓存失真与桶误删自愈。
2. **配置文件同步**：
   - [`resource/application-dev.yaml`](../resource/application-dev.yaml) 与线上 [`k3s-deployments/node-server/extra-config.yaml`](../../k3s-deployments/node-server/extra-config.yaml)：
     - 更新 `minio.clients[0].matcher` 为 `/(media|anime|fonts|bilive|bangumi|avatar)/.*`；
     - 可在 [`resource/application-main.yaml`](../resource/application-main.yaml) 新增默认配置项 `account.avatar.bucket: avatar`、`account.avatar.maxBytes: 262144`、`account.avatar.maxDimension: 512`。
3. **对象命名与孤儿清理**：
   - 对象路径：`/avatar/${uid}/${avatarVersion}.${ext}`；
   - 更换头像遵循 **「先上传新对象 → 再更新数据库 → 最后异步删除旧对象」** 顺序：即使新上传失败也不破坏现有头像；若数据库更新失败则回滚删除刚上传的新对象；旧对象删除失败仅记 `warn` 日志不阻塞主响应。

### 5. 接口契约与代理分发规范

全部接口挂载于 [`src/api/routes/account/authApi.js`](../src/api/routes/account/authApi.js)（复用既有 `basePath: '/auth'` 体系）：

#### 5.1 写接口（仅限 `node-account` / `client-account`）
- **`POST /auth/account/avatar`**（上传 / 更换本人头像）
  - 过滤器配置：`needSecret: () => 'mAou5820.authorization'`、`needAuth: needAccountAuth`（仅 `NEED_AUTH_CLIENT.ACCOUNT`）、`acceptType: TYPE_MULTIPART`、`bodyLimit: 512 * 1024`；
  - 请求体：`multipart/form-data`，文件字段名为 `avatar`（未命名匹配时兼容取首个附件）；
  - 成功响应：
    ```json
    {
      "uid": 1,
      "avatarVersion": "9f86d081884c3a1b",
      "avatarUrl": "/auth/avatar/1?v=9f86d081884c3a1b"
    }
    ```
- **`POST /auth/account/avatar/delete`**（移除自定义头像，恢复默认首字母占位）
  - 过滤器配置：`needSecret: () => 'mAou5820.authorization'`、`needAuth: needAccountAuth`；
  - 行为：读取旧 `avatar_minio_link` → 将 `auth_user.avatar_minio_link` 置为 `NULL` → 异步删除 MinIO 对象 → `invalidateUserAccessCache(uid)`；
  - 成功响应：
    ```json
    {
      "uid": 1,
      "avatarVersion": null,
      "avatarUrl": null
    }
    ```

#### 5.2 公开只读代理接口（供全端 `<img src>` 直接加载）
- **`GET /auth/avatar/:uid`**（路由正则 `"/avatar/(\\d+)$"`，`pathRegex: true`）
  - 过滤器配置：`ignoreSecret: true`（无 `needAuth`，与 [`animeImagesApi.js`](../src/api/routes/anime/animeImagesApi.js) 保持一致）；
  - 在 [`resource/application-main.yaml`](../resource/application-main.yaml) 的 `api.ipBlocker.blockIgnore` 中追加 `"/auth/avatar/*"`，防止管理后台用户列表批量加载头像误触发 IP 封禁；
  - **版本码 `?v=` 语义（Cache Buster，非历史版本定位器）**：
    - 服务端**始终只按 `:uid` 读取用户当前最新的 `avatar_minio_link`**（不保留历史对象，也不会按旧 `?v=` 去找已删除文件）；
    - 未刷新页面若携带旧 `?v=<oldVersion>` 请求到服务端，依然**返回最新头像（不会 404）**，仅将缓存头降级为短缓存，防止把新图永久错绑在旧版本号 URL 上；
    - 仅当用户主动移除头像或账号已被硬删除时才返回 `404`（前端 `UserAvatar` 的 `<img @error>` 自动回退首字母占位，无裂图）。
  - 查询与缓存策略：
    1. 通过 `resolveUserAccess(uid)` 读取缓存中的 `exists`、`avatarMinioLink` 及派生出的 `avatarVersion`、`avatarMime`（高频访问零 DB 查询）；
    2. `!access.exists || !access.avatarMinioLink || !access.avatarVersion` → 返回 `404`；
    3. 计算 `etag = \`"avatar-${uid}-${access.avatarVersion}"\``：若 `req.headers['if-none-match'] === etag`，直接返回 `304 Not Modified`（零 MinIO 回源）；
    4. 通过 `minioClient.getObjectStat` + `minioClient.getObject` 流式输出（设置 `res.__customPiped = true`），MinIO 返回 `NoSuchKey`/`NotFound` 时优雅降级为 `404`；
    5. 响应头：
       - `Content-Type: access.avatarMime || stat.metaData['content-type'] || 'image/webp'`
       - `Content-Length: stat.size`
       - `ETag: etag`
       - `X-Content-Type-Options: nosniff`
       - `Cross-Origin-Resource-Policy: cross-origin`
       - `Cache-Control`：当查询参数 `req.query.v === access.avatarVersion` 时返回 `public, max-age=31536000, immutable`；当 `?v` 缺失或为旧版本码时返回 `public, max-age=60`（绝不下发 `immutable`）。

#### 5.3 既有查询接口零破坏扩展
统一派生辅助函数 `buildAvatarUrl(uid, avatarVersion)` → 有版本号时返回 `/auth/avatar/${uid}?v=${avatarVersion}`，否则返回 `null`（返回相对路径，由各前端拼装各自 `apiBaseUrl`，解耦内外网与测试域名）：
- **`resolveUserAccess(uid)`**（[`rbacService.js`](../src/modules/account/service/rbacService.js)）：缓存并输出 `avatarMinioLink`（仅服务端内部使用）、`avatarVersion`、`avatarUrl`；
- **`POST /auth/checkAuth`**：新增 `avatarVersion`、`avatarUrl`；
- **`POST /auth/myAccess`**：新增 `avatarVersion`、`avatarUrl`；
- **`POST /auth/admin/listUsers`**：每项用户记录新增 `avatarVersion`、`avatarUrl`（绝不暴露内部 `avatarMinioLink`）。

### 6. 账号生命周期联动闭环
- **硬删除联动（`deleteUserByAdmin`）**：
  - 在 [`accountService.js`](../src/modules/account/service/accountService.js) 的 `deleteUserByAdmin` Step 2（清理外围资源阶段），若 `user.avatarMinioLink` 非空，幂等调用 `deleteAvatarObject(user.avatarMinioLink)` 清理 MinIO 头像（对象不存在或 MinIO 异常记录日志处理，不阻碍重试）；并在返回的 `purged` 摘要中记录 `avatarDeleted: boolean`；
- **改名与改昵称无影响**：头像对象键以不可变 `uid` 分目录，管理员 `renameUserByAdmin` 修改登录名或用户修改昵称均不影响头像路径与缓存；
- **缓存实时失效**：上传/删除头像、硬删除用户后均立即调用 `invalidateUserAccessCache(uid)`。

---

## 三、代码变更全景（`node-server` & `k3s-deployments`）

```text
node-server/
├── resource/
│   ├── application-main.yaml                                      # [修改] ipBlocker.blockIgnore 追加 /auth/avatar/*；新增 account.avatar 默认配置
│   ├── application-dev.yaml                                       # [修改] minio matcher 纳入 avatar
│   ├── application-sqlite.yaml                                    # [修改] account.auth_user 追加单列 avatar_minio_link
│   └── execution/<timestamp>/
│       └── account_auth_user_add_avatar.sort_1.sql                # [新增] 幂等增列迁移 SQL
├── src/
│   ├── api/
│   │   ├── filters/
│   │   │   └── requestBodyFilter.js                               # [修改] 修复 multipart boundary 提取（改用 contentType.parameters.boundary）
│   │   └── routes/account/
│   │       └── authApi.js                                         # [修改] 新增 /account/avatar、/account/avatar/delete、GET /avatar/:uid；扩展 checkAuth 返回字段
│   ├── common/utils/
│   │   ├── multipartUtil.js                                       # [修改] 改为纯 Buffer 边界切片并正确剥离末尾 \r\n
│   │   └── imageHeaderUtil.js                                     # [新增] 零依赖 WebP/PNG/JPEG 魔数与分辨率头校验工具
│   ├── core/instance/
│   │   └── minioClient.js                                         # [修改] 修复 #clientReady 判空缺陷；putObject 支持 NoSuchBucket 懒建桶单次重试
│   └── modules/account/
│       ├── repository/accountRep.js                               # [修改] 查询补齐头像列；新增 updateAvatarById / clearAvatarById
│       └── service/
│           ├── rbacService.js                                     # [修改] resolveUserAccess 缓存 avatarMinioLink / avatarVersion / avatarUrl
│           ├── accountAvatarService.js                            # [新增] 头像校验、MinIO 上传/旧图清理/代理流式输出、硬删除清理
│           └── accountService.js                                  # [修改] getMyAccess / listUsersWithRoles 补齐 avatar 字段；deleteUserByAdmin 级联清理 MinIO 头像
└── test/
    ├── multipartUtil.test.js                                      # [新增] Multipart 二进制无损解析与 boundary 边界测试
    └── accountAvatar.test.js                                      # [新增] 图像魔数/宽高校验、上传替换、删除、304/404 代理与硬删除级联单测

k3s-deployments/
└── node-server/
    └── extra-config.yaml                                          # [修改] minio-media.matcher 纳入 avatar
```

---

## 四、分阶段实施与验证 Checklist（`node-server`）

### Phase 1: 基础设施修复与数据迁移
- [x] **1.1** 修复 `src/api/filters/requestBodyFilter.js` 的 boundary 解析，重构 `src/common/utils/multipartUtil.js` 为纯 Buffer 切片并正确剥离末尾 `\r\n`。
- [x] **1.2** 加固 `src/core/instance/minioClient.js`：修复 `#clientReady` 判空；`putObject` 支持捕获 `NoSuchBucket` 后无状态自动 `makeBucket`（忽略 `BucketAlreadyOwnedByYou`）并重试一次。
- [x] **1.3** 新增 `src/common/utils/imageHeaderUtil.js`（零原生依赖解析 WebP VP8/VP8L/VP8X、PNG IHDR、JPEG SOF 与魔数白名单校验）。
- [x] **1.4** 更新 `resource/application-sqlite.yaml` 的 `auth_user` DDL 并编写 `resource/execution/20261209_100000/account_auth_user_add_avatar.sort_1.sql`；同步更新 `application-main.yaml`（`ipBlocker.blockIgnore` 与 `account.avatar`）、`application-dev.yaml` 及 `k3s-deployments/node-server/extra-config.yaml` 的 MinIO matcher。

### Phase 2: 头像业务服务与路由接入
- [x] **2.1** 更新 `accountRep.js`、`rbacService.js` 与 `authorizationFilter.js`：读写单列 `avatar_minio_link`，在 `resolveUserAccess` 中由 `avatar_minio_link` 派生并缓存 `avatarVersion`、`avatarMime`、`avatarUrl`。
- [x] **2.2** 新增 `src/modules/account/service/accountAvatarService.js`：实现 `uploadMyAvatar`、`deleteMyAvatar`、`streamUserAvatar`、`purgeUserAvatarByLink`。
- [x] **2.3** 更新 `accountService.js` 与 `authApi.js`：挂载 `POST /auth/account/avatar`、`POST /auth/account/avatar/delete`、`GET /auth/avatar/:uid`；扩展 `/auth/checkAuth`、`/auth/myAccess`、`/auth/admin/listUsers` 返回 `avatarVersion` / `avatarUrl`；在 `deleteUserByAdmin` 接入 MinIO 头像级联清理。

### Phase 3: 自动化验证与跨仓联调
- [x] **3.1** 对全部新增与改动文件运行 `node --check` 语法校验。
- [x] **3.2** 编写并运行 `test/multipartUtil.test.js` 与 `test/accountAvatar.test.js`（隔离内存库 + Mock MinIO）：
  - [x] 验证 Multipart 解析二进制文件逐字节无损、兼容引号 boundary 与多字段；
  - [x] 验证 SVG / 伪造头 / 超 256KB / 超 `512×512` 均被拦截返回 `400` / `413`；
  - [x] 验证 WebP / PNG / JPEG 上传落 MinIO、替换时清理旧对象、移除头像清空字段并删对象；
  - [x] 验证 `GET /auth/avatar/:uid` 正确返回 `Content-Type` / `ETag` / `CORP`、匹配 `?v=` 下发 `immutable` 强缓存、旧 `?v=` 仍返回最新头像并降级为 `max-age=60`（无 `immutable`）、`If-None-Match` 命中返回 `304`、无头像或已删除用户返回 `404`；
  - [x] 验证 `deleteUserByAdmin` 硬删除用户时同步清理 MinIO 头像对象。
- [x] **3.3** 回归 `test/accountLifecycleAndProfile.test.js`、`test/accountPortalApi.test.js`、`test/accountRbacAuth.test.js` 全量通过（8/8 PASS）。
- [ ] **3.4** 与 `node-account`、`node-manage` 及线上 K3s MinIO 完成端到端实机联调。

---

## 附录：历史旧方案原文归档（抽离自 `Todo-MagicBook.md` 第六章）

> 以下内容完整保留自原 `Todo-MagicBook.md` 第六章，仅供历史追溯与对比参考，**不再作为实施依据**。

### 1. 业务目标与设计准则（旧）
- **业务目标**：在现有认证机制基础上，为 `account` 模块扩展用户资料详情管理（昵称、邮箱、手机号、性别、简介、个性化扩展）及自定义头像上传与储存服务。
- **核心准则**：
  - **分表隔离原则**：`auth_user` 表保持纯粹（仅存账号密码认证信息），新增 `user_profile` 承载可公开及易变的用户资料，从根源上杜绝查询用户资料时密码哈希外泄的风险。
  - **严禁二进制入库**：图片等非结构化文件禁止以 BLOB 或 Base64 存入 SQLite，统一存储至系统既有的 MinIO 对象存储，数据库仅保存相对路径。
  - **标准规格与极致压缩**：服务端通过 `sharp` 强制归一化转码为 `256×256` 的 `.webp` 格式，质量系数设为 80，体积压至 20~40KB。
  - **前后端协同体验**：前端提供交互式自由缩放与移动裁切弹窗（如 Cropper 方案）；服务端负责合规性校验、安全防伪与强制规格转码兜底。

### 2. 数据库 DDL 规范（旧）
在 `account` 库中新增 `user_profile` 表配置：

```yaml
sqlite:
  db:
    account:
      # 新增用户资料详情表 (逻辑弱关联 auth_user.id)
      - tableName: user_profile
        DDL: |
          CREATE TABLE user_profile (
            `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
            `uid` INTEGER NOT NULL,
            `nickname` VARCHAR(50) DEFAULT NULL,
            `avatar` VARCHAR(255) DEFAULT NULL,
            `email` VARCHAR(100) DEFAULT NULL,
            `phone` VARCHAR(20) DEFAULT NULL,
            `gender` INTEGER NOT NULL DEFAULT 0,
            `bio` VARCHAR(255) DEFAULT '',
            `extra` TEXT DEFAULT NULL,
            `update_time` DATETIME NOT NULL,
            `create_time` DATETIME NOT NULL,
            CONSTRAINT `idx_user_profile_uid` UNIQUE (`uid`)
          );
          CREATE INDEX `idx_user_profile_email` ON user_profile(`email`);
```

### 3. 头像存储与访问规范（旧 - MinIO 架构）
- **Bucket 划分**：在 MinIO 中规划 `avatar`（或复用系统默认存储桶并在对象键加前缀）。
- **对象 Key 命名策略**：`avatar/{uid}/{timestamp}.webp`（携带时间戳作为文件名，天然规避浏览器强缓存导致头像更新不及时的问题）。
- **生命周期清理**：用户更换头像时，异步调用 `minioClient.deleteObject` 清理用户在 MinIO 中的历史头像，避免孤儿文件长期堆积。
- **缺省兜底策略**：用户尚未上传头像且已绑定邮箱时，自动回退到 Cravatar / Gravatar 国内加速源 (`https://cravatar.cn/avatar/{md5(email)}?d=identicon`)。

### 4. 图像转码与压缩实现规范（旧 - `sharp`）
- **技术选型**：使用 `sharp` 库（底层基于 `libvips` C 库，单张头像转码耗时 ≤ 15ms，自带主流架构预编译二进制）。
- **转码管道配置**：
  - 自动校正 EXIF 旋转角度（`.rotate()`）。
  - 居中安全裁切填充（`.resize(256, 256, { fit: 'cover', position: 'center' })`）。
  - WebP 编码压缩（`.webp({ quality: 80, alphaQuality: 85, effort: 4 })`）。
  - 输出 `Buffer` 直接对接现有 `minioClient.putObject`。

### 5. API 接口定义与协议契约（旧）
- **`POST /account/profile/get`**（获取个人详细资料）
  - 鉴权：`needAuth: true`，提取 `req.userInfo.id` 作为 `uid`。
  - 返回：`{ uid, uname, nickname, avatar, email, phone, gender, bio, extra }`。
- **`POST /account/profile/update`**（更新个人基本资料）
  - 鉴权：`needAuth: true`。
  - 请求参数：`{ nickname?: string, email?: string, phone?: string, gender?: number, bio?: string, extra?: string|object }`。
- **`POST /account/avatar/upload`**（上传并设置新头像）
  - 鉴权：`needAuth: true`。
  - 请求体格式：`multipart/form-data`（字段名为 `avatar` 或第一附件）。
  - 校验：大小限制 ≤ 5MB，MIME 限制为 JPG / PNG / WEBP / GIF。
  - 响应：`{ avatar: string, size: number }`。

### 6. 原实施任务清单（旧 Phase 6，已废弃归档）
- [ ] 6.1 安装 `sharp` 依赖并创建 `src/common/utils/imageUtil.js` 图像处理工具函数。
- [ ] 6.2 在 `resource/application-sqlite.yaml` 中增加 `user_profile` 表 DDL，并于 `resource/execution/` 创建迁移脚本保证平滑热更新。
- [ ] 6.3 创建 `src/modules/account/repository/userProfileRep.js`，实现用户资料查询、Upsert 与头像路径更新。
- [ ] 6.4 创建 `src/modules/account/service/userProfileService.js`，实现资料读写、头像裁切压缩、MinIO 上传与旧头像异步清理。
- [ ] 6.5 创建 `src/api/routes/account/profileApi.js`，开放资料查询、更新及头像上传接口。
- [ ] 6.6 编写端到端自动化测试脚本，验证鉴权拦截、大图转码为 256×256 WebP、体积压缩达标及 MinIO 存储闭环。
