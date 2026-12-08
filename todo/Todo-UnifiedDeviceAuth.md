# 统一设备管理与 JWT `deviceId` 强绑定升级设计方案 (`node-server`)

> 本文档定义将跨端在线设备管理统一收口至 **`account` 领域模块**，并在全生态客户端升级 **持久化 `device-id` 上报 + JWT Payload 强绑定 + `device-id` 请求头一致性校验** 的架构方案、数据库迁移、接口契约与零停机灰度切换路线。  
> 配套前端 Tab 化会话与设备管理设计见 [`node-account/todo/Todo-UnifiedDeviceSessions.md`](../../node-account/todo/Todo-UnifiedDeviceSessions.md)；  
> 配套 `.js` 版本化迁移引擎与启动生命周期分层设计见 [`Todo-MigrationAndBootstrap.md`](./Todo-MigrationAndBootstrap.md)（本次存量设备迁移将作为首个 `.js` 迁移脚本落地，不在 `application.js` 新增迁移代码）。

---

## 一、背景与设计目标

### 1. 当前痛点
1. **数据模型割裂**：活跃登录会话存在 Redis (`authTokenStore`)，而设备白名单 `sync_devices` 私有存放在 `magic_book.db` 中。一台在线的 Magic Book 设备在账号中心同时出现两次（上方会话一条、下方同步设备一条），踢会话与删设备状态不同步。
2. **领域越界**：`node-account` 账号中心为了展示同步设备，不得不跨域调用 `/magic-book/device/*` 并携带 `magic-book` 业务秘钥；其他 Web 客户端（`node-manage`、`node-anime`、`node-media` 等）缺乏统一的设备身份与备注能力。
3. **LRU 误淘汰隐患**：`authorizationStore` 按单端 `maxTokenStore`（默认 3）做淘汰，同一台设备清 Token 反复重登可能把同客户端的另一台正常设备挤下线。
4. **裸 Token 跨设备复用风险**：目前 `decodeAuthorization` 仅校验 `decode.clientId === req.headers['client-id']`，若裸 `Bearer` Token 意外泄露，在另一台设备直接粘贴即可使用。

### 2. 核心目标
- **单一事实来源**：在 `account.db` 建立全生态统一的 `user_devices` 表，由 `modules/account` 统一管理所有客户端的设备登记、自定义备注名、活跃时间与授权吊销。
- **风格全局统一**：
  - 请求头统一采用**无 `x-` 前缀的小写 kebab-case**：`device-id`（与现有 `secret`、`client-id`、`client-secret` 100% 一致，符合 RFC 6648）；
  - `/auth/*` 全部接口的 JSON Body 入参与响应字段统一采用 **`camelCase`**（与 `/auth/resetPassword` 的 `newPassword` 及前端 JS/Vue 属性保持一致）。
- **会话与设备强绑定**：登录时将 `deviceId` 写入 JWT Payload；后续业务请求必须通过 `device-id` 请求头传入一致的设备标识，由 `decodeAuthorization` 强制比对。
- **同设备幂等覆盖**：同一 `(uid, clientId, deviceId)` 重新登录时，自动淘汰该设备自身绑定的旧 Token，不误伤同端其他设备。
- **零停机平滑升级**：支持「阶段 1 条件强校验 → 全端灰度升级 → 阶段 2 全局强制」两阶段切换；保留 `/magic-book/device/*` 薄兼容层（保持原入参格式不变），确保老版本桌面端/Android/PWA 无缝运行；**PAT / MCP 令牌 (`/mcp`, `/mcp/*`) 完全豁免**。

---

## 二、跨端设备标识与通信协议规范

### 1. HTTP 传输协议（规避 Header 非 ASCII 坑）

> **关键约束**：HTTP 请求头只允许 ISO-8859-1 (ASCII) 字符。桌面端主机名或用户设备名常含中文/Emoji，直接放请求头会触发浏览器 `fetch` 抛出编码异常。因此采用 **「纯 ASCII 标识走 Header，可读元信息走登录 Body」** 的协议：

```http
secret: <base64>
client-id: client-account
client-secret: <base64>
device-id: <uuid>
Authorization: Bearer <token>
```

| 阶段 | 字段 | 位置 | 格式与约束 | 必填性 |
| :--- | :--- | :--- | :--- | :--- |
| **登录 (`POST /auth/login`)** | `device-id` | Request Header | ASCII 字符串 `^[a-zA-Z0-9._:-]{8,64}$`（推荐 UUID v4） | 阶段 1 可选，阶段 2 必填 |
| **登录 (`POST /auth/login`)** | `deviceName` | JSON Body | UTF-8 可读设备名（≤ 100 字，如 `Chrome 131 · Windows 11` / `MacBook Pro`） | 可选（缺省后端按 UA 兜底生成） |
| **登录 (`POST /auth/login`)** | `platform` | JSON Body | 小写平台标识（≤ 32 字，如 `web` / `web-pwa` / `android` / `ios-pwa` / `macos` / `windows` / `linux` / `vscode`） | 可选（缺省后端按 UA 推断） |
| **登录后所有鉴权请求** | `device-id` | Request Header | 必须与当前 JWT Payload 中的 `deviceId` 完全一致 | 当 JWT 含 `deviceId` 时**强制必填** |

> 命名约束说明：全站统一只规范 `device-id` 请求头与 `camelCase` Body 字段（不混用 `x-device-id` 或 `snake_case`）。

### 2. Web 客户端统一设备采集规范 (`deviceUtil.js`)
所有 Web 前端（`node-account`、`node-manage`、`node-todo`、`node-anime`、`node-media`、`node-api-post`）采用一致的采集逻辑：
1. **持久 `deviceId`**：
   - 存储键：`localStorage`（如各项目保留自身键或统一前缀 `mb_device_id`；`node-todo` 沿用已有 `mb_todo_device_id` 避免存量设备变更）。
   - 首次访问生成 `crypto.randomUUID()` 并持久化。
   - **严禁在 `logout()` 时清除 `deviceId`**，仅清理登录 `token`，保证同一浏览器再次登录复用同一设备身份。
2. **可读 `deviceName` 与 `platform`**：
   - 优先使用现代 Client Hints（HTTPS + Chromium）：
     ```js
     const uaData = navigator.userAgentData;
     const hints = uaData?.getHighEntropyValues
       ? await uaData.getHighEntropyValues(['platform', 'platformVersion', 'model', 'architecture'])
       : null;
     ```
     - Windows 平台根据 `platformVersion` 主版本号（`>= 13` 识别为 `Windows 11`，否则 `Windows 10`）；
     - 移动端优先取 `model`（如 `Pixel 9`）；桌面端拼出 `Chrome · Windows 11`、`Edge · macOS (arm64)` 等。
   - Safari / Firefox / HTTP 本地开发环境平滑降级为 `navigator.userAgent` 解析（如 `Safari · macOS`、`Firefox · Linux`）。
3. **原生/插件客户端**：
   - `magic-book`（Electron）：沿用持久化 UUID + `os.hostname()` + `process.platform`（`win32`/`darwin`/`linux`）；
   - `vsc-magic-book-todo`（VS Code）：使用 `globalState` 持久 UUID + `VS Code (${os.hostname()})` + `vscode`；
   - Android（Capacitor）：使用持久 UUID + 机型名 + `android`。

---

## 三、数据库模型与存量迁移 (`account.db`)

### 1. 新增统一设备表 `account.db -> user_devices`
同步更新 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml)（`account` 库下）与增量迁移脚本 `resource/execution/<timestamp>/account_user_devices.sort_1.sql`（数据库列名沿用 SQL `snake_case`，在 Repository 层统一映射为 JS `camelCase`）：

```sql
-- ==============================================================================
-- 迁移说明: 全生态统一用户设备管理表 (account.db -> user_devices)
-- 替代分散在 magic_book.db 的 sync_devices，统一纳管所有客户端设备与会话绑定
-- ==============================================================================

CREATE TABLE IF NOT EXISTS user_devices (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uid` INTEGER NOT NULL,
  `client_id` VARCHAR(64) NOT NULL,
  `device_id` VARCHAR(64) NOT NULL,
  `device_name` VARCHAR(100) NOT NULL,
  `custom_name` VARCHAR(64) DEFAULT NULL,
  `platform` VARCHAR(32) NOT NULL DEFAULT 'web',
  `token_hash` VARCHAR(64) DEFAULT NULL,
  `last_login_ip` VARCHAR(64) DEFAULT NULL,
  `last_user_agent` VARCHAR(200) DEFAULT NULL,
  `last_active_time` DATETIME NOT NULL,
  `create_time` DATETIME NOT NULL,
  CONSTRAINT `idx_user_devices_uid_client_device` UNIQUE (`uid`, `client_id`, `device_id`)
);
CREATE INDEX IF NOT EXISTS `idx_user_devices_uid_active` ON user_devices(`uid`, `last_active_time` DESC);
CREATE INDEX IF NOT EXISTS `idx_user_devices_uid_device` ON user_devices(`uid`, `device_id`);
CREATE INDEX IF NOT EXISTS `idx_user_devices_token_hash` ON user_devices(`token_hash`);
```

**字段设计要点**：
- **`UNIQUE (uid, client_id, device_id)`**：按客户端隔离，避免不同应用意外撞 ID；同时建 `idx_user_devices_uid_device` 支持 Magic Book 同步路径快速按 `(uid, device_id)` 查验白名单。
- **`custom_name` 与 `device_name` 分离**：每次登录自动刷新 `device_name`（如系统升级 Win10 → Win11），但**绝不覆盖**用户手动设置的 `custom_name`（如「公司 MacBook Chrome」）；展示名统一按 `customName || deviceName` 计算。
- **`token_hash`**：记录该设备当前绑定的活跃会话 Hash（登出/踢出会话时置 `NULL`，移除设备时整行删除并级联销毁 Redis Token）。

### 2. 存量 `magic_book.db -> sync_devices` 一次性版本迁移（`.js` 迁移脚本）
依托 [`Todo-MigrationAndBootstrap.md`](./Todo-MigrationAndBootstrap.md) 扩展后的 `migrationsService.js`，在同批次目录 `resource/execution/<timestamp>/` 下提供成对脚本，**无需在 `application.js` 增加任何迁移调用**：
- `account_user_devices.sort_1.sql`：在 `account.db` 创建 `user_devices` 表与索引；
- `account_migrate_sync_devices.sort_2.js`（`dbs: ['account']`）：
  1. 读取 `magic_book.db -> sync_devices` 中的全部历史设备行；
  2. 按 `platform` 推断 `client_id`：`android` → `magic-book-android`、`*-pwa` → `magic-book-pwa`、`vscode` → `magic-book-vscode`、其余默认 `magic-book-desktop`；
  3. 使用 `INSERT OR IGNORE INTO user_devices (...)` 幂等导入 `account.db`，执行成功后写入 `execution.db -> migrations` 台账，后续重启永久跳过；
  4. `magic_book.db -> sync_devices` 保留只读备份，待稳定运行一个周期后再评估清理。

### 3. 跨 SQLite 库事务解耦（Magic Book 同步模块）
此前 [`syncService.js`](../src/modules/magicBook/service/syncService.js)、[`todoService.js`](../src/modules/magicBook/service/todoService.js)、[`vaultService.js`](../src/modules/magicBook/service/vaultService.js) 会将 `magic_book.db` 的事务对象 `tx` 传给 `syncDeviceRep.updateActiveTime(..., tx)`。迁入 `account.db` 后改为：
- **写入前置校验**：调用 `userDeviceService.assertDeviceAuthorized(uid, deviceId)`（查询 `account.db`，不依赖 `magic_book` 事务），若设备不存在返回 `401 Device authorization has been revoked.`；
- **提交后更新活跃时间**：在 `magic_book.db` 事务成功提交后，独立调用 `userDeviceService.touchDeviceActiveTime(uid, deviceId, clientId)`（带 60s 内存节流，避免高频同步放大 SQLite 写锁）。

---

## 四、JWT 绑定、鉴权校验与两阶段灰度策略

### 1. 环境配置开关 (`auth.deviceBinding`)
在 `application.yaml` / 生产 ConfigMap 的 `auth` 节点新增可选配置：

```yaml
auth:
  deviceBinding:
    # 'conditional' (默认，阶段1): JWT 含 deviceId 时必校 Header；老 Token 与未改造端兼容放行
    # 'strict' (阶段2): /auth/login 强制要求 device-id，且所有会话鉴权强制双重匹配
    mode: 'conditional'
    # 在 conditional 模式下，可按 clientId 逐步收紧强校验（例如先对 client-account、client-manage 生效）
    strictClients: []
```

### 2. 登录流 (`POST /auth/login` → `accountService.userLogin`)
1. 解析 `deviceId = getRequestDeviceId(req)`（读取 `req.headers['device-id']`，校验 `^[a-zA-Z0-9._:-]{8,64}$`，非法格式直接 `400`）；
2. 若当前命中 `strict` 策略（`mode === 'strict'` 或 `strictClients.includes(clientId)`）且缺少 `deviceId` → 返回 `400 Missing required header: device-id.`；
3. 若存在 `deviceId`：
   - **同设备旧 Token 清理**：查询 `user_devices` 中 `(uid, clientId, deviceId)` 的既有 `tokenHash`，若存在则先调用 `deleteToken(oldTokenHash)`，防止同设备重登占用额外 `maxTokenStore` 槽位；
   - **写入 JWT Payload**：`createToken({ id, uname, roles, clientId, deviceId, loginIp, userAgent })`；
   - **登记/刷新设备表**：`userDeviceService.upsertDeviceOnLogin({ uid, clientId, deviceId, deviceName, platform, tokenHash, loginIp, userAgent })`；
4. 若阶段 1 下未传 `deviceId`（老客户端）：沿用现有逻辑签发不含 `deviceId` 的 JWT，不写 `user_devices`。

### 3. 鉴权校验流 (`authorizationService.decodeAuthorization`)
在 [`authorizationService.js`](../src/modules/authorization/authorizationService.js#L184-L202) 中紧邻 `clientId` 校验增加 `deviceId` 强比对：

```js
const reqDeviceId = getRequestDeviceId(req);
const isStrictClient = isStrictDeviceBinding(clientId);

if (decode.clientId !== clientId) {
    __throwMessage('Invalid token.');
}
if (decode.deviceId) {
    // 只要 JWT 已绑定 deviceId，任何模式下都必须与请求头 device-id 严格一致
    if (!reqDeviceId || reqDeviceId !== decode.deviceId) {
        __throwMessage('Device mismatch.');
    }
} else if (isStrictClient) {
    // 严格模式下拒绝未绑定 deviceId 的历史 Token，强制重新登录升级
    __throwMessage('Device binding required.');
}
```

- **性能与活跃度刷新**：校验通过后，如存在 `decode.deviceId`，按 5 分钟内存节流异步刷新 `user_devices.last_active_time` 与 `last_login_ip`，确保在线设备时间准确且几乎零写放大。
- **PAT / MCP 豁免**：`apiTokenService.verifyApiToken()` 与 `/mcp`、`/mcp/*` 鉴权链路完全独立，**不校验 `device-id`**。

### 4. 登出与全端踢出联动
- `POST /auth/logout`：请求体支持可选 `{ removeDevice?: boolean }`（默认 `false`）；销毁当前 Redis Token，若当前 JWT 含 `deviceId`，默认将 `user_devices.token_hash` 置 `NULL`（传 `removeDevice: true` 时删除设备行）。
- `POST /auth/resetPassword`：`deleteTokenByUid(uid)` 后同步将 `user_devices` 中该用户所有记录的 `token_hash` 置 `NULL`。
- 主动移除设备 (`POST /auth/devices/remove`)：删除 `user_devices` 行并级联 `deleteToken(device.tokenHash)`。

---

## 五、统一会话与设备管理 API 契约（`/auth/*` 全量 `camelCase`）

在现有 `/auth/sessions/*` 与新增 `/auth/devices/*` 上形成统一接口簇（均使用 `secret: mAou5820.authorization`，面向登录用户自身，入参和响应全量统一 `camelCase`）：

### 1. `POST /auth/sessions/list`（融合升级）
返回当前用户的**全端融合视图**（合并 Redis 在线会话 + `user_devices` 已登记设备，并附带按客户端汇总的 `clients` 元数据供前端 Tab 栏直接渲染）：

```json
{
  "total": 4,
  "onlineTotal": 3,
  "offlineTotal": 1,
  "clients": [
    {
      "clientId": "client-account",
      "clientLabel": "账号与安全中心",
      "clientCategory": "account",
      "onlineCount": 1,
      "offlineCount": 0,
      "hasCurrent": true
    },
    {
      "clientId": "magic-book-desktop",
      "clientLabel": "Magic Book 桌面端",
      "clientCategory": "magicBook",
      "onlineCount": 1,
      "offlineCount": 1,
      "hasCurrent": false
    }
  ],
  "sessions": [
    {
      "recordId": "client-account:550e8400-e29b-41d4-a716-446655440000",
      "sessionId": "a1b2c3d4e5f60718",
      "isOnline": true,
      "isCurrent": true,
      "clientId": "client-account",
      "clientLabel": "账号与安全中心",
      "clientCategory": "account",
      "deviceId": "550e8400-e29b-41d4-a716-446655440000",
      "deviceName": "Chrome 131 · Windows 11",
      "customName": "家里台式机 Chrome",
      "displayName": "家里台式机 Chrome",
      "platform": "web",
      "hasDeviceRecord": true,
      "issuedAt": "2026-12-08T01:00:00.000Z",
      "expiresAt": "2027-01-07T01:00:00.000Z",
      "lastActiveAt": "2026-12-08T01:20:00.000Z",
      "loginIp": "192.168.1.50",
      "userAgent": "Mozilla/5.0 ..."
    }
  ]
}
```

**融合合并规则**：
1. 在线会话若携带 `deviceId`（或 `hash` 匹配到 `user_devices.token_hash`），与对应 `user_devices` 行合并为**单条记录**（`isOnline: true, hasDeviceRecord: true`）；
2. 未升级老客户端的在线会话无 `deviceId`，正常返回（`isOnline: true, hasDeviceRecord: false, deviceId: null`）；
3. `user_devices` 中 Token 已过期或已登出的历史登记设备，作为离线设备附带返回（`isOnline: false, sessionId: null, hasDeviceRecord: true`）；
4. 排序：当前会话置顶 → 在线优先于离线 → `lastActiveAt` 倒序。

### 2. `POST /auth/sessions/revoke`
- 请求体：`{ sessionId: string, removeDevice?: boolean }`（默认 `removeDevice: false`）
- 响应：`{ success: true, sessionId: string, clientId: string, removedDevice: boolean }`
- 行为：销毁 Redis Token 并将关联 `user_devices.token_hash` 置 `NULL`；若 `removeDevice === true`，同时删除该 `user_devices` 记录（对 Magic Book 同步端即同步撤销设备准入）。

### 3. `POST /auth/sessions/revokeClient`
- 请求体：`{ clientId: string, keepCurrent?: boolean, removeDevices?: boolean }`（默认 `keepCurrent: true, removeDevices: false`）
- 响应：`{ success: true, clientId: string, revokedCount: number }`

### 4. `POST /auth/sessions/revokeOthers`
- 请求体：`{ removeDevices?: boolean }`（默认 `removeDevices: false`）
- 响应：`{ success: true, revokedCount: number }`

### 5. `POST /auth/devices/rename`（新增：自定义设备备注名）
- 请求体：`{ clientId: string, deviceId: string, customName: string | null }`
- 响应：`{ success: true, clientId: string, deviceId: string, customName: string | null, displayName: string }`
- 约束：`customName` 去除首尾空格后 ≤ 64 字，传空字符串或 `null` 表示恢复默认自动识别名；仅允许修改当前 `uid` 自己的设备。

### 6. `POST /auth/devices/remove`（新增：彻底移除已登记设备）
- 请求体：`{ clientId: string, deviceId: string }`
- 响应：`{ success: true, clientId: string, deviceId: string }`
- 行为：删除 `user_devices` 中对应记录，若绑定了活跃 `token_hash` 则级联调用 `deleteToken` 立即踢出下线。

### 7. 兼容代理层：`/magic-book/device/{register,list,remove}`
- 保留全部路由与既有入参/出参格式（入参保持 `device_id` / `device_name` / `platform`，出参保持既有 camelCase 字段），内部委托给 `userDeviceService`（使用当前请求的 `req.userInfo.clientId`），老版本 Magic Book 桌面端 / PWA / Android / VS Code 零改动无缝衔接。

---

## 六、全生态客户端升级清单（8 个客户端）

按依赖关系与收益高低分三批推进：

| 批次 | 项目 | Client ID | 核心改造文件 | 改造要点 |
| :---: | :--- | :--- | :--- | :--- |
| **第 1 批（核心闭环）** | `node-server` | — | `requestUtil.js`、`authorizationService.js`、`accountService.js`、`userDeviceRep.js`、`userDeviceService.js`、`authApi.js`、`deviceApi.js`、`syncService.js`、`todoService.js` | 建 `user_devices` 表 + 迁移 + JWT `deviceId` 绑定 + `device-id` 校验开关 + `/auth/*` 融合接口全量 `camelCase` |
| **第 1 批（门户验证）** | `node-account` | `client-account` | `src/utils/deviceUtil.js`、`src/api/httpClient.js`、`src/api/authApi.js`、`src/views/SessionsView.vue` | 接入 `device-id` 与 `deviceName`/`platform` 上报；改造会话管理页为客户端 Tab 化融合视图 + 重命名 + 移除 |
| **第 2 批（高频 Web）** | `node-manage` | `client-manage` | `src/api/baseService.js` + 新增 `deviceUtil.js` | 请求拦截统一附 `device-id`，登录 Body 附 `deviceName`/`platform`，登出保留 `deviceId` |
| **第 2 批（高频 Web）** | `node-todo` | `magic-book-pwa` / `magic-book-android` | `src/api/httpClient.js`、`src/api/todoApi.js`、`src/platform/platformAdapter.js` | 复用现有 `mb_todo_device_id` 放入 `device-id` 请求头，登录 Body 附 `deviceName`/`platform` |
| **第 2 批（桌面/插件）** | `magic-book` | `magic-book-desktop` | `src/modules/authorization/main/authHttpClient.js`、`authManager.js` | 复用已有 `session.deviceId` 放入 `device-id` 请求头，登录 Body 附 `deviceName`/`platform` |
| **第 2 批（桌面/插件）** | `vsc-magic-book-todo` | `magic-book-vscode` | `src/api/httpClient.ts`、`src/constants/todoConsts.ts` | 将持久化插件 `deviceId` 放入 `device-id` 请求头，登录 Body 附 `deviceName`/`platform` |
| **第 3 批（其余 Web）** | `node-anime` | `client-anime` | `src/api/baseService.js` + 新增 `deviceUtil.js` | 同 `node-manage` |
| **第 3 批（其余 Web）** | `node-media` | `client-media` | `src/api/baseService.js` + 新增 `deviceUtil.js` | 同 `node-manage` |
| **第 3 批（按需）** | `node-api-post` | `client-api-post` | 若有登录态封装则补充 `device-id` | 如仅作开发调试工具，可在 `strictClients` 阶段保持豁免或补齐 |

---

## 七、分阶段实施计划与验收 Checklist (`node-server`)

### Phase 1: 迁移引擎前置与数据层
- [x] **1.0** 按 [`Todo-MigrationAndBootstrap.md`](./Todo-MigrationAndBootstrap.md) 完成 `migrationsService.js` 的 `.js` 迁移扩展与 `src/bootstrap/index.js` 收口。
- [x] **1.1** 更新 `resource/application-sqlite.yaml`（`account` 库新增 `user_devices`），编写 `account_user_devices.sort_1.sql` 与 `account_migrate_sync_devices.sort_2.js`（由 `doMigrations()` 托管，不改 `application.js`）。
- [x] **1.2** 实现 `src/modules/account/repository/userDeviceRep.js` 与 `src/modules/account/service/userDeviceService.js`（活跃时间节流更新、重命名、移除并级联删 Token）。
- [x] **1.3** 改造 `magicBook` 模块（`deviceApi.js`、`syncDeviceService.js`、`syncService.js`、`todoService.js`、`vaultService.js`）改调 `userDeviceService` 并解耦跨库事务。

### Phase 2: JWT `deviceId` 绑定与 `/auth/*` 统一 `camelCase`
- [x] **2.1** 在 `src/common/utils/requestUtil.js` 新增 `getRequestDeviceId(req)`（读取 `req.headers['device-id']` 并校验格式 `^[a-zA-Z0-9._:-]{8,64}$`）。
- [x] **2.2** 改造 `accountService.userLogin`：接收 `{ deviceId, deviceName, platform }`，写入 JWT Payload、清理同设备旧 Token、自动登记/更新 `user_devices`、支持 `deviceBinding` 开关控制。
- [x] **2.3** 改造 `authorizationService.decodeAuthorization` 与 `authorizationStore.listTokensByUid`：实现 JWT `deviceId` 与 `device-id` 请求头强比对，并回传 `deviceId` 元数据。
- [x] **2.4** 升级 `authApi.js`：统一 `/auth/sessions/*` 为全量 `camelCase` 并融合设备视图，扩展 `/auth/sessions/revoke`（支持 `removeDevice`），新增 `/auth/devices/rename` 与 `/auth/devices/remove`，改造 `logout` / `resetPassword` 清理 `token_hash`。

### Phase 3: 测试与灰度切换
- [x] **3.1** 更新并补充单元测试（`test/unifiedDeviceAuth.test.js` 等全量 18/18 通过，覆盖条件/严格模式、`device-id` 缺头/错头 401、同设备重登替换旧 Token、重命名/移除级联、融合列表与 `camelCase` 契约）。
- [x] **3.2** 保持默认 `mode: 'conditional'` 部署上线，结合升级后的 `node-account` 完成实机端到端联调（已验证通过）。
- [x] **3.3** 陆续完成第 2、3 批客户端升级后，在生产配置中切换 `mode: 'strict'` 完成全端强绑定收口（已完成升级验证与生产配置切换）。
