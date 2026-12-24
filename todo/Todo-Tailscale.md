# `node-server` Tailscale Auth-Key 动态托管与机器巡检设计方案

> 本文档规划 `node-server` 接入 Tailscale API v2，基于单一受管标签 `tag:mihomo-client` 实现 Mihomo/Clash 多设备 `auth-key` 的动态签发、SQLite 持久化接管、临期自动轮换，以及 `tag:mihomo-client` 机器的只读巡检能力（僵尸机器清理留作待办）。
>
> 前置关联文档：[`todo/Todo-ClashTailscaleDevice.md`](./Todo-ClashTailscaleDevice.md)（本方案实施后，将由本地 SQLite 彻底取代静态文件 `device-conf.yaml`）。
>
> 配套前端管理页设计文档：[`../node-manage/todo/Todo-Tailscale.md`](../node-manage/todo/Todo-Tailscale.md)

---

## 一、背景、边界与核心决策

### 1. 现状与痛点
- 当前 `GET /clash/config.yml?type=tailscale&device=<name>`（[`src/modules/clash/service/clashTailscaleService.js`](../src/modules/clash/service/clashTailscaleService.js)）依赖宿主机静态文件 `clash.path.tailscale/device-conf.yaml` 维护各设备 `auth-key`；
- Tailscale `auth-key` 最长有效期仅 90 天，到期前需手工到控制台重新生成并更新配置文件；
- 缺少对 `tag:mihomo-client` 下活跃/离线机器的统一观测手段。

### 2. 已确认的核心决策
1. **彻底由 SQLite 接管**：移除 `device-conf.yaml` 文件读取逻辑，所有受管设备与 `auth-key` 均由新建的本地 SQLite 数据库（`tailscale.db`）统一维护；`proxy-conf.yaml` 与 `rules-conf.yaml` 仍沿用原有融合逻辑。
2. **面向“经常重新连接”场景的默认 Key 策略**：
   - `reusable: true`（必填核心：客户端经常重连/重载配置，single-use key 在首次认证后即失效，重连会失败，因此默认可复用）；
   - `ephemeral: true`（默认临时节点：离线后由 Tailscale 自动清理，减少频繁重连产生的重复僵尸设备；单设备支持按需覆写为 `false`）；
   - `preauthorized: true`（自动授权入网，免后台人工审批）；
   - `tags: ['tag:mihomo-client']`（OAuth Client 强制要求带 tag，且带 tag 节点默认禁用 180 天 Node Key 过期）；
   - `expirySeconds: 7776000`（默认 90 天上限，支持按设备自定义）。
3. **单一 Tag 严格隔离**：
   - 仅操作与查询 `tag:mihomo-client` 相关的 `auth-key` 与 `machine`；
   - 其他 tag 及无 tag 个人设备一律忽略、不落库、不修改、不删除。
4. **僵尸机器清理留作待办（本期只读巡检）**：
   - 本期仅实现 `tag:mihomo-client` 机器的只读拉取与疑似僵尸机扫描报告；
   - 在代码层预留清理入口方法，但**本期严禁真正调用 Tailscale 删除机器接口**；判定规则、白名单与自动删除策略留待后续评审确认。

---

## 二、Tailscale 侧前置配置（人工操作）

在启用服务端功能前，需在 Tailscale Admin Console 完成两项一次性配置：

1. **ACL 声明 `tag:mihomo-client`**（Access Controls / Policy File）：
   - 在 `tagOwners` 中声明 `"tag:mihomo-client": ["autogroup:admin"]`；
   - 在 `acls` / `grants` 中为 `tag:mihomo-client` 授予其所需的内网/子网访问权限（最小权限原则）。
2. **创建受限 OAuth Client**（`Settings -> Trust credentials -> OAuth`）：
   - 授予以下 Scope，且**均只绑定 `tag:mihomo-client`**：
     - `auth_keys`（Write）：签发、列举、吊销 `tag:mihomo-client` 对应的 auth-key；
     - `devices:core`（Write，已完成配置）：查询机器在线/离线状态，并在二期清理启用后删除 `tag:mihomo-client` 下的僵尸机器。
   - 妥善保存 `client_id` 与 `client_secret`，通过**未入库配置或 K3S ConfigMap（`node-server-extra-config`）**注入服务端，严禁提交到 Git 仓库。

---

## 三、应用配置与 Schema 设计

### 1. 配置项结构（`resource/application-main.yaml` 默认非敏感项 + 私有配置注入凭证）

```yaml
tailscale:
  enable: false
  apiBaseUrl: https://api.tailscale.com
  tailnet: "-"
  managedTag: "tag:mihomo-client"
  keyDescriptionPrefix: "ns-mihomo-"
  useProxy: true
  timeoutMs: 10000
  oauth:
    clientId: ""      # 敏感项：仅在私有配置 / K3S ConfigMap 注入
    clientSecret: ""  # 敏感项：仅在私有配置 / K3S ConfigMap 注入
  keyDefaults:
    reusable: true
    ephemeral: true
    preauthorized: true
    expirySeconds: 7776000 # 90 天（上限）
  rotation:
    renewBeforeDays: 7     # 距离过期不足 7 天触发自动轮换
    oldKeyGraceHours: 24   # 新 key 落库后，旧 key 保留 24 小时宽限期再吊销，避免未刷新订阅的客户端重连失败
  machineScan:
    staleOfflineDays: 14   # 仅用于只读巡检标记“疑似僵尸机”，不触发删除

schedule:
  tailscaleSync:
    enable: false
    cron: 0 30 3 * * *
```

### 2. 配置注册表同步（[`src/common/config/schemas/businessSchema.js`](../src/common/config/schemas/businessSchema.js)）
- 按项目 ConfigRegistry 规范补充上述 `tailscale.*` 字段的 Zod 校验规则：
  - `tailscale.managedTag` 必须以 `tag:` 开头；
  - `tailscale.oauth.clientId`、`tailscale.oauth.clientSecret` 标记 `sensitive: true`，避免配置体检/导出接口泄露；
  - `tailscale.keyDefaults.expirySeconds` 校验范围为 `3600 ~ 7776000`；
- 实施完成后运行 `npm run gen:config-doc` 同步更新配置文档。

---

## 四、SQLite 数据库与迁移设计

### 1. 新增独立数据库 `tailscale`（`db/tailscale.db`）
延续项目按业务领域分库（`kuro.db`、`account.db`、`magic_book.db` 等）的约定，在 [`resource/application-sqlite.yaml`](../resource/application-sqlite.yaml) 新增 `tailscale` 库定义，不改动 SQLite 既有 `journal_mode`。

### 2. 核心表：`tailscale_device_key`

```sql
CREATE TABLE IF NOT EXISTS tailscale_device_key (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `device` VARCHAR(64) NOT NULL,
  `hostname` VARCHAR(100) DEFAULT NULL,
  `tag` VARCHAR(64) NOT NULL DEFAULT 'tag:mihomo-client',
  `key_id` VARCHAR(64) DEFAULT NULL,
  `auth_key_cipher` TEXT DEFAULT NULL,
  `reusable` INTEGER NOT NULL DEFAULT 1,
  `ephemeral` INTEGER NOT NULL DEFAULT 1,
  `preauthorized` INTEGER NOT NULL DEFAULT 1,
  `expiry_seconds` INTEGER NOT NULL DEFAULT 7776000,
  `key_created_at` DATETIME DEFAULT NULL,
  `key_expires_at` DATETIME DEFAULT NULL,
  `prev_key_id` VARCHAR(64) DEFAULT NULL,
  `prev_key_revoke_after` DATETIME DEFAULT NULL,
  `enabled` INTEGER NOT NULL DEFAULT 1,
  `status` VARCHAR(24) NOT NULL DEFAULT 'active',
  `remark` VARCHAR(255) DEFAULT NULL,
  `last_rotated_at` DATETIME DEFAULT NULL,
  `last_sync_at` DATETIME DEFAULT NULL,
  `create_time` DATETIME NOT NULL,
  `update_time` DATETIME NOT NULL,
  CONSTRAINT `idx_ts_device_unique` UNIQUE (`device`)
);
CREATE INDEX IF NOT EXISTS `idx_ts_device_key_id` ON tailscale_device_key(`key_id`);
CREATE INDEX IF NOT EXISTS `idx_ts_device_status_expires` ON tailscale_device_key(`enabled`, `status`, `key_expires_at`);
```

#### 字段说明与安全约束
- **`device`**：逻辑设备标识（如 `macbook`、`iphone`），仅允许 `^[a-zA-Z0-9._-]{1,64}$`，且屏蔽 `__proto__` / `constructor` / `prototype`；
- **`auth_key_cipher`**：Tailscale 仅在 `POST /keys` 创建响应中返回一次明文 `tskey-auth-...`，服务端立即使用项目现有 [`aesCrypto.encrypt`](../src/core/instance/aesCrypto.js) 加密后落库；仅在内部为 Clash 配置覆写时解密使用，**管理查询接口与日志严禁输出明文**；
- **`prev_key_id` / `prev_key_revoke_after`**：轮换新 key 时不立即切断旧 key，而是先写新 key 入库生效、将旧 `key_id` 记入 `prev_key_id` 并设置宽限到期时间（默认 +24 小时），避免客户端尚未拉取最新订阅时重连失败；宽限期满后由定时任务自动吊销；
- **`status`**：枚举为 `active`（正常可用）、`invalid`（远端失效/被手动吊销待补签）、`disabled`（手动禁用）。

### 3. 幂等升迁 SQL
- 在 `resource/execution/<YYYYMMDD_HHMMSS>/tailscale_init_device_key.sort_1.sql` 中编写上述幂等建表与建索引 SQL（`IF NOT EXISTS`），并同步维护 `resource/application-sqlite.yaml`。

---

## 五、模块架构与核心流程设计

新增业务模块 `src/modules/tailscale/`：

```text
src/modules/tailscale/
├── constants/
│   └── tailscaleConst.js          # 状态枚举、设备名校验正则、默认常量、安全错误文案
├── client/
│   └── tailscaleClient.js         # Tailscale API v2 封装（OAuth Token 单飞缓存 + 双重 tag 边界校验）
├── repository/
│   └── tailscaleDeviceKeyRep.js   # tailscale.db -> tailscale_device_key 数据访问层
└── service/
    ├── tailscaleKeyService.js     # 设备与 Auth-Key 全生命周期管理、对账与临期自动轮换
    └── tailscaleMachineService.js # tag:mihomo-client 机器只读巡检 + 僵尸清理预留入口
```

### 1. Tailscale API 客户端（`tailscaleClient.js`）
- **OAuth Token 管理**：
  - 调用 `POST /api/v2/oauth/token`（`grant_type=client_credentials`）换取 1 小时有效 `access_token`；
  - 内存缓存 + `in-flight Promise` 单飞防并发重复换票，提前 5 分钟自动刷新；遇到 `401` 时清空缓存并自动重试一次；
  - 遵循 `tailscale.useProxy` 配置决定是否复用 `axios.proxy`（默认读取 `__env.get('axios.proxy')`），超时时间取 `tailscale.timeoutMs`。
- **严格单 Tag 边界保护**：
  - `createAuthKey(options)`：强制 `tags = [managedTag]`，拒绝任何外部传入的非受管 tag；`description` 自动拼接 `${keyDescriptionPrefix}${device}`；
  - `listManagedAuthKeys()`：调用 `GET /api/v2/tailnet/{tailnet}/keys?all=true`，仅返回 `capabilities.devices.create.tags` 包含 `managedTag` 的条目；
  - `getAuthKey(keyId)`：调用 `GET /api/v2/tailnet/{tailnet}/keys/{keyId}`，校验属于 `managedTag`；
  - `deleteAuthKey(keyId)`：调用 `DELETE /api/v2/tailnet/{tailnet}/keys/{keyId}` 前，先确认该 key 属于 `managedTag` 且（匹配托管前缀或在本地库中有记录），防止误删其他 key；
  - `listManagedDevices()`：调用 `GET /api/v2/tailnet/{tailnet}/devices?fields=all`，**严格过滤**仅保留 `Array.isArray(d.tags) && d.tags.includes(managedTag)` 的机器；
  - `deleteDevice(nodeId)`：**本期仅保留占位方法，默认直接抛出禁用保护异常**，杜绝误调。
- **错误与脱敏规范**：
  - 所有异常捕获后仅记脱敏错误到 `__log.error`（严禁打印 `client_secret`、`access_token`、`tskey-auth-...`），对外一律通过 `__throwMessage` 抛出安全提示，不透传原始 `Error.message` 或上游响应堆栈。

### 2. Auth-Key 生命周期服务（`tailscaleKeyService.js`）
- **创建设备并签发 Key（`createDeviceKey`）**：
  1. 校验 `device` 合法性与唯一性、归一化 `hostname` 及策略参数（缺省回落 `tailscale.keyDefaults`）；
  2. 调用 `tailscaleClient.createAuthKey(...)` 申请带 `tag:mihomo-client` 的 key；
  3. 使用 `aesCrypto.encrypt` 加密 `key` 并写入 SQLite；
  4. **异常补偿**：若本地 SQLite 写入失败，立即尝试调用 `tailscaleClient.deleteAuthKey(keyId)` 回滚远端 key，避免产生孤儿 key。
- **订阅读取入口（`getEffectiveDeviceConfig(device)`）**：
  - 校验 `device` 格式 → 查询 SQLite 中 `device = ? AND enabled = 1` 的记录；
  - 校验 `status === 'active'`、`auth_key_cipher` 非空且 `key_expires_at` 未过期；
  - 解密 `auth_key_cipher` 返回 `{ authKey, hostname }`；
  - 任一条件不满足则记录脱敏告警日志并抛出 `__throwMessage('Invalid tailscale device.', -1, 400)`。
- **轮换 Key（`rotateDeviceKey(device, { revokeImmediately = false, reason })`）**：
  1. 校验设备存在；
  2. 申请新 key（沿用该设备存储的 `reusable` / `ephemeral` / `preauthorized` / `expiry_seconds`）；
  3. 更新 SQLite：写入新 `key_id`、`auth_key_cipher`、`key_created_at`、`key_expires_at`、`last_rotated_at`；若原 `key_id` 存在：
     - 当 `revokeImmediately === true`：立即调用 `deleteAuthKey(oldKeyId)`，清空 `prev_key_id`；
     - 当 `revokeImmediately === false`（默认）：写入 `prev_key_id = oldKeyId`、`prev_key_revoke_after = now + oldKeyGraceHours`；
  4. 若原记录已有尚未吊销的更早 `prev_key_id`，顺手尝试吊销之，避免堆积。
- **定时对账与自动续期（`syncAndRotateExpiringKeys(trigger)`）**：
  1. 若 `!tailscale.enable` 或 OAuth 凭证未配置，安全跳过并记告警日志；
  2. 拉取远端 `managedTag` 下的全部 key，构建 `remoteKeyMap(keyId -> meta)`；
  3. **处理宽限期到期的旧 Key**：扫描 SQLite 中 `prev_key_id IS NOT NULL AND prev_key_revoke_after <= now` 的记录，若远端仍存在则调用 `deleteAuthKey(prev_key_id)` 并清空本地 `prev_key_*` 字段；
  4. **对账与临期轮换**：遍历本地 `enabled = 1` 的所有设备记录：
     - 触发轮换条件（满足其一）：
       - 本地 `key_id` 为空；
       - `key_id` 在远端已不存在或远端标记 `invalid === true` / 已过期 / 已吊销；
       - 距离 `key_expires_at` 剩余时间 `<= renewBeforeDays` 天；
     - 逐台执行 `rotateDeviceKey(device, { revokeImmediately: false, reason })`（单台失败不影响其他设备继续处理，记录失败明细）；
     - 无需轮换的设备仅刷新 `last_sync_at`（若远端 `expires` 有微调则同步对齐）；
  5. **远端孤儿 Key 仅提示不自动删**（保守策略）：识别远端带有 `keyDescriptionPrefix` 但不在本地任何 `key_id` / `prev_key_id` 中的活跃 key，输出到巡检摘要供人工核查；
  6. 汇总执行统计（`checked`、`rotated`、`revokedPrev`、`failed`、`orphanKeys`），当发生轮换或异常时发送系统通知。

### 3. 机器只读巡检服务（`tailscaleMachineService.js`）
- **`scanManagedMachines()`（本期实施，严格只读）**：
  1. 调用 `tailscaleClient.listManagedDevices()` 拉取 `tag:mihomo-client` 机器；
  2. 查询本地 SQLite 的 `device -> hostname` 映射，辅助关联归属；
  3. 对每台机器计算状态：
     - 在线判定：`connectedToControl === true`；
     - 离线时长：仅在 `connectedToControl === false` 且 `lastSeen` 有效时计算 `offlineDays`；
     - 疑似僵尸机标记（仅标记，**不删除**）：
       - `stale_offline`：离线且 `offlineDays >= staleOfflineDays`；
       - `duplicate_hostname_offline`：同基础主机名（如 `mihomo-macbook` / `mihomo-macbook-1`）存在多台机器且当前机器处于离线状态；
       - `untracked_hostname`：带有 `tag:mihomo-client` 但主机名未匹配本地任何已知设备（仅提示）；
  4. 返回结构化报告：`{ managedTag, scannedAt, total, online, offline, suspectCount, suspects, devices }`（脱敏输出关键运维字段：`nodeId`、`hostname`、`name`、`addresses`、`connectedToControl`、`lastSeen`、`offlineDays`、`ephemeral`、`tags`、`matchedDevice`、`suspectReasons`）。
- **`cleanupStaleMachines(options)`（预留待办入口，本期不执行删除）**：
  - 保留方法签名与 JSDoc 注释，当前实现固定仅调用 `scanManagedMachines()` 并返回 `{ executed: false, mode: 'scan-only', message: 'Zombie machine cleanup is pending design approval.', report }`，**绝不触发任何写/删 API**。

### 4. Clash 模块接管改造（`src/modules/clash/`）
- [`src/modules/clash/service/clashTailscaleService.js`](../src/modules/clash/service/clashTailscaleService.js)：
  - 保留 `concatTailscale(data)`（合并 `proxy-conf.yaml` 与 `rules-conf.yaml`）及 `applyTailscaleDeviceOverride(yamlContent, deviceConfig)`（保留注释覆写 `auth-key` 与 `hostname`）；
  - 将 `resolveTailscaleDeviceConfig(device)` 改为 `async`，**完全移除 `device-conf.yaml` 文件读取逻辑**，委托给 `tailscaleKeyService.getEffectiveDeviceConfig(device)`；
- [`src/modules/clash/service/clashService.js`](../src/modules/clash/service/clashService.js)：
  - 将 `resolveTailscaleDeviceConfig(options?.device)` 改为 `await resolveTailscaleDeviceConfig(options?.device)`；
- [`src/modules/clash/constants/clashFileNameConst.js`](../src/modules/clash/constants/clashFileNameConst.js)：
  - 移除不再使用的 `TAILSCALE_DEVICE_FILE_NAME` 常量；
- [`src/api/routes/clashApi.js`](../src/api/routes/clashApi.js)：
  - `GET /clash/config.yml?type=tailscale&device=<name>` 接口契约保持 100% 向后兼容，更新 JSDoc 说明设备数据源已切换为 SQLite。

---

## 六、HTTP 管理接口设计（`src/api/routes/tailscaleApi.js`）

遵循全站 RBAC 与 `test/routeAuthAudit.test.js` 规范：
- `basePath: '/tailscale'`，`defaults: { allowCIDR, needSecret }`；
- 在 [`src/modules/account/constants/permissionConst.js`](../src/modules/account/constants/permissionConst.js) 新增细粒度运维权限码：
  - `OPS_TAILSCALE_READ`（`ops:tailscale:read`，`implies: [MANAGE_ACCESS]`，`patIssuable: false`），并纳入 `USER_ROLE.OPS_VIEWER` 只读角色；
  - `OPS_TAILSCALE_WRITE`（`ops:tailscale:write`，`implies: [OPS_TAILSCALE_READ]`，`patIssuable: false`）；
- 路由鉴权：只读接口 `authManage(PERMISSION.OPS_TAILSCALE_READ)`，写/轮换接口 `authManage(PERMISSION.OPS_TAILSCALE_WRITE)`；
- **所有管理接口均不返回 `auth_key` 明文**，仅返回 `hasAuthKey`、`keyId`、过期时间与策略元数据。

| 接口 | 方法 | 权限 | 用途 |
| :--- | :--- | :--- | :--- |
| `/tailscale/status` | `GET` | `OPS_TAILSCALE_READ` | 查询运行态非敏感配置摘要（是否启用、OAuth 是否就绪、受管 tag 与默认策略/阈值，不含任何密钥） |
| `/tailscale/devices` | `GET` | `OPS_TAILSCALE_READ` | 查询 SQLite 中所有受管设备与 key 状态（无明文） |
| `/tailscale/devices/create` | `POST` | `OPS_TAILSCALE_WRITE` | 新增设备并调 Tailscale API 创建 `tag:mihomo-client` auth-key 入库 |
| `/tailscale/devices/update` | `POST` | `OPS_TAILSCALE_WRITE` | 更新设备 `hostname` / `enabled` / `remark` / 策略（可选 `rotateNow` 立即按新策略重签） |
| `/tailscale/devices/rotate` | `POST` | `OPS_TAILSCALE_WRITE` | 手动为指定 `device` 轮换新 auth-key（支持 `revokeImmediately`） |
| `/tailscale/devices/delete` | `POST` | `OPS_TAILSCALE_WRITE` | 删除本地设备记录，并可选吊销远端关联的 `key_id` / `prev_key_id` |
| `/tailscale/keys/sync` | `POST` | `OPS_TAILSCALE_WRITE` | 手动触发一次 Auth-Key 对账、旧 key 清理与临期轮换 |
| `/tailscale/machines/scan` | `GET` | `OPS_TAILSCALE_READ` | 只读扫描 `tag:mihomo-client` 机器在线状态与疑似僵尸机报告（不执行删除） |

---

## 七、定时任务与通知事件设计

### 1. 定时任务（`src/jobs/schedule/tailscaleSyncSchedule.js`）
- 使用 `defineScheduleJob` 定义：
  - `scheduleKey: 'tailscaleSync'`
  - `jobName: 'Tailscale Sync'`
  - `defaultCron: '0 30 3 * * *'`（每天 03:30 执行）
  - `meta`：`group: SCHEDULE_GROUP.INTEGRATION`，`tags: ['同步', '代理', 'Tailscale']`
- 执行逻辑：
  1. 先执行 `syncAndRotateExpiringKeys('Schedule')`（Auth-Key 对账、旧 key 宽限期到期吊销、临期自动轮换）；
  2. 再执行 `scanManagedMachines()`（只读扫描 `tag:mihomo-client` 机器，记录巡检日志；若存在疑似僵尸机则推送提醒通知，**不删除任何机器**）。

### 2. 领域通知收敛（[`src/modules/notification/constants/notificationConst.js`](../src/modules/notification/constants/notificationConst.js)）
- 新增主事件 `NOTIFICATION_EVENT.TAILSCALE = 'tailscale'`，默认受众映射至 `PERMISSION.OPS_NOTIFICATION_SYSTEM`；
- 在 `NOTIFICATION_EVENT_META` 注册元数据，收敛 `extra.action`：
  - `key-rotated`：Auth-Key 自动/手动轮换汇总（`INFO` / `SUCCESS`）；
  - `key-sync-failed`：对账、续期或吊销失败告警（`WARN` / `ERROR`）；
  - `machine-scan-report`：定时巡检发现疑似僵尸机提醒（`INFO` / `WARN`，仅报告不删除）。

---

## 八、二期方案：僵尸机器清理、白名单保护与审计记录（已确认）

> Tailscale 侧 OAuth Client 已具备 `devices:core:write`（仅绑定 `tag:mihomo-client`），以下四项设计已全部确认，作为二期实施依据。

### 1. 判定规则与手动删除分工（已确认）
- **定时自动清理**：仅使用全局统一离线阈值 `tailscale.machineScan.staleOfflineDays`（不区分设备类型），仅针对 `tag:mihomo-client` 且 `connectedToControl === false`、离线时长 `>= staleOfflineDays`、且不在白名单中的机器；
- **同名重复节点**：定时任务不做特殊抢先清理限制，页面巡检继续标出 `duplicate_hostname_offline` 提示，由管理员在 `node-manage` 界面自行挑选并手动删除；
- **新增后端接口**：
  - `POST /tailscale/machines/delete`（`OPS_TAILSCALE_WRITE`）：支持传入 `{ nodeIds: string[], force?: boolean, reason?: string }` 进行单台或批量手动删除；后端先拉取当前 `tag:mihomo-client` 机器校验目标归属（非受管 tag 一律拒绝 403）、校验白名单保护（命中受保护节点且未传 `force: true` 时拒绝 409），删除后逐条写入审计记录表；
  - `POST /tailscale/machines/cleanup`（`OPS_TAILSCALE_WRITE`）：支持管理员手动触发一次离线僵尸机清理（支持 `{ dryRun?: boolean }` 覆盖演练模式，复用同一套白名单与熔断逻辑）；
  - `GET /tailscale/machines/logs`（`OPS_TAILSCALE_READ`）：分页查询清理与演练审计记录（支持 `page`、`pageSize`、`runType`、`action`、`keyword` 筛选）。

### 2. 设备白名单保护机制（已确认）
- 在 `tailscale_device_key` 表新增字段 `protect_machine INTEGER NOT NULL DEFAULT 0`：
  - 同步更新 `resource/application-sqlite.yaml`；
  - 在 `resource/execution/` 新增迁移脚本：`sort_1.sql` 幂等建 `tailscale_machine_cleanup_log` 表，`sort_2.js` 检查 `PRAGMA table_info(tailscale_device_key)` 缺失 `protect_machine` 时再执行 `ALTER TABLE`，兼容全新库与历史升级库不报重复列错误；
- 匹配逻辑：若远端机器的 `hostname`（或去后缀基础主机名）命中任意一条 `protect_machine = 1` 的本地设备，或命中静态配置 `tailscale.machineCleanup.protectedHostnames`：
  - **定时自动清理**：强制跳过该机器，并在记录表留痕 `action = 'skipped_protected'`；
  - **页面手动删除**：卡片展示「受保护」护盾徽章，手动删除时弹出强化二次确认（后端默认拒绝，需显式传 `force: true` 才放行）；
  - `scanManagedMachines()` 返回的每台机器对象新增 `protected: boolean` 与 `protectSource: 'device' | 'config' | null` 字段，便于前端直观展示。

### 3. 执行安全护栏与配置项（已确认）
新增 `tailscale.machineCleanup` 配置段（同步注册至 `businessSchema.js`、`application-main.yaml`、`application-dev.yaml` 及 `GET /tailscale/status` 非敏感摘要）：

```yaml
tailscale:
  machineCleanup:
    enable: false             # 是否开启定时自动清理（false 时定时任务仅只读巡检，不影响管理员手动删）
    dryRun: true              # 演练开关：true 时定时任务只模拟筛选、写记录与通知，不调用 DELETE API
    maxDeletePerRun: 5        # 单次定时清理最大删除数量熔断上限（1 ~ 50），超出则整批中止不删并告警
    protectedHostnames: []    # 可选静态受保护主机名白名单（大小写不敏感）
```

护栏行为约定：
- **单次熔断上限**：定时清理算出本次候选待删数量 `N > maxDeletePerRun` 时，**一台不删、整批中止**，写入 `action = 'aborted_circuit_breaker'` 审计记录，并发送 `NOTIFICATION_EVENT.TAILSCALE`（`extra.action = 'machine-cleanup-aborted'`，`level = ERROR`）告警；
- **`dryRun` 灰度演练**：`dryRun: true` 时将所有命中阈值的机器写入 `run_type = 'schedule_dry_run'`、`action = 'dry_run_match'` 记录并汇总通知，确认准确后再置 `dryRun: false` 正式自动清理；
- **管理员手动删除**：页面点选删除不受 `dryRun` 与定时熔断限制，但仍严格受 `tag:mihomo-client` 隔离校验、白名单二次确认（`force: true`）及审计落库约束；
- **通知事件收敛扩展**：继续沿用 `NOTIFICATION_EVENT.TAILSCALE`，新增 `extra.action` 值 `machine-cleanup-report`（自动清理/演练结果汇总）与 `machine-cleanup-aborted`（熔断中止告警）。

### 4. 审计记录表设计（已确认）
在 `tailscale.db` 新增 `tailscale_machine_cleanup_log` 表，持久化记录所有自动清理、`dryRun` 演练、白名单跳过、熔断中止与管理员手动删除记录：

```sql
CREATE TABLE IF NOT EXISTS tailscale_machine_cleanup_log (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `run_type` VARCHAR(24) NOT NULL,
  `trigger_by` VARCHAR(64) NOT NULL,
  `action` VARCHAR(32) NOT NULL,
  `node_id` VARCHAR(64) DEFAULT NULL,
  `hostname` VARCHAR(100) DEFAULT NULL,
  `matched_device` VARCHAR(64) DEFAULT NULL,
  `offline_days` REAL DEFAULT NULL,
  `reason` VARCHAR(128) DEFAULT NULL,
  `detail` TEXT DEFAULT NULL,
  `create_time` DATETIME NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_ts_cleanup_log_time` ON tailscale_machine_cleanup_log(`create_time` DESC, `id` DESC);
CREATE INDEX IF NOT EXISTS `idx_ts_cleanup_log_node` ON tailscale_machine_cleanup_log(`node_id`, `create_time`);
```

- 字段说明：
  - `run_type`：`schedule_cleanup`（定时真删）/ `schedule_dry_run`（定时演练）/ `manual_cleanup`（手动触发批量清理）/ `manual_delete`（页面手动点删）；
  - `action`：`deleted` / `dry_run_match` / `skipped_protected` / `aborted_circuit_breaker` / `failed`；
  - `GET /tailscale/machines/logs` 返回 `{ total, page, pageSize, items }`，供 `node-manage` 新增第 3 个页签「清理记录」展示。

---

## 九、实施与验收 Checklist

> 以下清单已按实际实施与自动化验证结果回填（`[x]` 为已完成并验证，`[ ]` 为待人工联调或待办讨论项）。

- [x] **1.1** 配置与 Schema：在 `resource/application-main.yaml` 与 `src/common/config/schemas/businessSchema.js` 新增 `tailscale.*` 及 `schedule.tailscaleSync` 配置项（凭证标 `sensitive: true`），并运行 `npm run gen:config-doc` 更新 `docs/CONFIG_REFERENCE.md`。
- [x] **1.2** 数据库与迁移：更新 `resource/application-sqlite.yaml` 新增 `tailscale` 库及 `tailscale_device_key` 表定义，并在 `resource/execution/20261223_154000/tailscale_init_device_key.sort_1.sql` 新增幂等建表 SQL（未触碰 `db/*.db` 生产文件）。
- [x] **1.3** Tailscale 客户端与仓储：实现 `src/modules/tailscale/constants/tailscaleConst.js`、`client/tailscaleClient.js`（OAuth 单飞缓存、代理支持、单 tag 强约束与脱敏错误处理）及 `repository/tailscaleDeviceKeyRep.js`（关闭敏感 SQL 参数日志打印）。
- [x] **1.4** Auth-Key 服务与机器只读巡检：实现 `service/tailscaleKeyService.js`（增/改/删/轮换/宽限期吊销/对账续期、AES 加密存储与创建回滚）与 `service/tailscaleMachineService.js`（只读巡检 + `cleanupStaleMachines` 只读占位入口）。
- [x] **1.5** Clash 模块接管：改造 `clashTailscaleService.js`、`clashService.js`、`clashFileNameConst.js` 与 `clashApi.js`，彻底移除 `device-conf.yaml` 依赖并由 SQLite 接管。
- [x] **1.6** 权限、管理接口、定时任务与通知：在 `permissionConst.js` / `roleConst.js` 新增 `OPS_TAILSCALE_READ` / `OPS_TAILSCALE_WRITE` 权限码（并授予 `OPS_VIEWER` 只读权限），新增 `src/api/routes/tailscaleApi.js`、`src/jobs/schedule/tailscaleSyncSchedule.js`，并在 `notificationConst.js` 补充 `NOTIFICATION_EVENT.TAILSCALE`。
- [x] **1.7** 隔离单元测试与校验：
  - 新增 `test/tailscaleManagement.test.js`（隔离临时目录 SQLite + Mock Tailscale HTTP 客户端，覆盖 OAuth 缓存、单 tag 拦截、AES 加解密、宽限期轮换、临期续期、孤儿 Key 只报不删、机器只读巡检、`cleanupStaleMachines` 永不调用删除接口及 `EXPLAIN QUERY PLAN` 索引命中）；
  - 更新 `test/clashTailscaleDevice.test.js` 适配 SQLite 接管后的解密覆写、禁用/过期/非法参数校验；
  - 运行 `node --check` 与 `node --test test/tailscaleManagement.test.js test/clashTailscaleDevice.test.js test/routeAuthAudit.test.js test/authEnginePipeline.test.js test/accountRbacAuth.test.js test/configRegistry.test.js test/migrations.test.js test/notificationObservability.test.js` 全部通过（17/17）。
- [x] **1.8** 后端状态摘要接口补充（配合 `node-manage` 管理页）：新增 `getTailscaleRuntimeStatus()` 与 `GET /tailscale/status`（`OPS_TAILSCALE_READ`），补充单测并重新运行 `tailscaleManagement.test.js`、`clashTailscaleDevice.test.js`、`routeAuthAudit.test.js`、`configRegistry.test.js` 全部通过。
- [x] **1.9** 生产联调（待人工）：在 Tailscale 控制台配置 `tag:mihomo-client` ACL 与 OAuth Client，通过私有配置 / K3S ConfigMap 注入凭证，通过 `node-manage` 页面（或 `/tailscale/devices/create`）初始化真实设备并验证 Mihomo 订阅拉取与只读机器巡检输出。（已联调验证）
- [x] **2.1** 数据库与配置扩展：`tailscale_device_key` 增补 `protect_machine` 列、新增 `tailscale_machine_cleanup_log` 表及幂等迁移脚本（`20261223_173000/tailscale_machine_cleanup_log.sort_1.sql` + `tailscale_device_key_add_protect.sort_2.js`），在 `application-main.yaml` / `application-dev.yaml` / `businessSchema.js` 补充 `tailscale.machineCleanup.*` 配置项并运行 `npm run gen:config-doc`。
- [x] **2.2** 后端清理、白名单与记录实现：放开 `tailscaleClient.deleteManagedDevice`（删除前强校验目标机器必须携带 `tag:mihomo-client`），实现 `cleanupStaleMachines`（统一离线阈值 + 白名单跳过 + `dryRun` + 熔断上限）、`deleteManagedMachines`（管理员手动单删/批删 + 受保护节点 `force` 保护）与 `listMachineCleanupLogs`，接入 `tailscaleApi.js`、`tailscaleSyncSchedule.js` 与 `notificationConst.js`。
- [x] **2.3** 前端联动（`node-manage`）：设备弹窗与卡片新增「保护机器」开关/徽标；Tab 2 机器卡片新增单删与勾选批量删除（受保护节点强化二次确认）及演练触发；新增第 3 个页签「清理记录」（`TailscaleCleanupLogsTab.vue`）展示 `tailscale_machine_cleanup_log`。
- [x] **2.4** 隔离单测与双仓校验：补充自动清理、`dryRun`、白名单跳过、熔断中止、非受管 tag 删除拦截、手动删除审计日志及 `EXPLAIN QUERY PLAN` 索引命中单测，通过 `node --test`（15/15）与 `node-manage` `npm run check`。
- [x] **2.5** 二期生产联调（待人工）：重启 `node-server` 执行迁移后，先以 `machineCleanup.dryRun: true` 演练验证「清理记录」与白名单跳过效果，确认无误再按需开启正式自动清理。（已联调验证）
