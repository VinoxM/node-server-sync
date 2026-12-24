# `node-server` Clash Tailscale 多设备动态覆写设计方案

> 本文档对应 `GET /clash/config.yml` 在 `type=tailscale` 场景下的多设备 `auth-key` / `hostname` 映射与动态覆写改造。
>
> **状态说明**：本方案的 `device-conf.yaml` 文件映射部分已由 [`todo/Todo-Tailscale.md`](./Todo-Tailscale.md)（SQLite `tailscale.db` 动态托管方案）彻底取代。

---

## 一、现状与改造目标

1. **现状**：
   - `GET /clash/config.yml`（[`src/api/routes/clashApi.js`](../src/api/routes/clashApi.js)）仅根据 `req.query.type` 判断是否返回 `latest-tailscale.yaml`，对文件内容不做任何动态处理；
   - 合并落盘阶段（[`src/modules/clash/service/clashBackupService.js`](../src/modules/clash/service/clashBackupService.js) / [`src/modules/clash/service/clashTailscaleService.js`](../src/modules/clash/service/clashTailscaleService.js)）直接读取 `clash.path.tailscale` 目录下的 `proxy-conf.yaml` 与 `rules-conf.yaml` 静态写入单一的 `latest-tailscale.yaml`；
   - `proxy-conf.yaml` 仅写死单一 `auth-key`，多设备拉取订阅时会共享同一个 Tailscale `auth-key` 且无法按设备区分 `hostname`。
2. **目标**：
   - 采用 **Tailscale 配置目录独立映射文件**（`clash.path.tailscale` 下的 `device-conf.yaml`），与现有 `proxy-conf.yaml`、`rules-conf.yaml` 同目录维护，独立于代码仓库，新增或轮换密钥即改即生效，无需重新执行 `/clash/concat`；
   - 在 `GET /clash/config.yml` 接口支持 `?type=tailscale&device=<name>` 查询参数（**强制校验，无默认回退**）：
     - **传入合法 `device`**：请求时动态覆写 `proxies` 中 `type === 'tailscale'` 节点的 `auth-key`，若设备配置包含 `hostname` 则同步覆写 `hostname`，完整保留 YAML 结构与文件头部注释；
     - **未传 `device` 或传入非法/未配置的 `device`**（含缺失、空字符串、多值数组、映射文件缺失、设备未定义或未配置有效 `auth-key`）：一律显式返回 HTTP `400`，不回退默认配置，避免设备误用其他设备身份。

---

## 二、配置文件与数据结构设计

### 1. 设备映射文件 (`<clash.path.tailscale>/device-conf.yaml`)

常量定义新增 `TAILSCALE_DEVICE_FILE_NAME: 'device-conf.yaml'`，放置于现有 `clash.path.tailscale` 目录（默认 `/mnt/data/.config/clash/tailscale/device-conf.yaml`）。

支持以下两种顶层结构（推荐顶层 `devices:` 写法，与 `proxy-conf.yaml` / `rules-conf.yaml` 风格一致；亦兼容直接扁平映射）：

```yaml
# 推荐写法
devices:
  macbook:
    auth-key: tskey-auth-xxxxxxxxxxxxxxxx
    hostname: mihomo-macbook
  iphone:
    auth-key: tskey-auth-yyyyyyyyyyyyyyyy
    hostname: mihomo-iphone
  # 仅覆写 auth-key 时可简写为纯字符串
  ipad: tskey-auth-zzzzzzzzzzzzzzzz
```

字段规范：
- `auth-key`（兼容 `authKey` 别名）：必填，trim 后必须为非空字符串；覆写目标节点的 `auth-key` 属性；
- `hostname`：可选，trim 后为非空字符串时写入/覆写目标节点的 `hostname` 属性；未配置时保留节点原有值。

### 2. 安全约束
- URL 仅传递逻辑设备名（如 `device=macbook`），不直接传递真实 `tskey-auth-...`；
- 查表使用 `Object.prototype.hasOwnProperty.call` 并屏蔽原型链属性名（`__proto__`、`constructor`、`prototype`）；
- 所有日志严禁输出 `auth-key` 明文；
- 任何参数错误、文件解析异常均通过 `__throwMessage` 抛出安全提示，不向客户端透传原始文件系统路径或运行时 `Error.message`。

---

## 三、模块改动设计

### 1. 常量与类型定义
- [`src/modules/clash/constants/clashFileNameConst.js`](../src/modules/clash/constants/clashFileNameConst.js)：
  - 新增 `TAILSCALE_DEVICE_FILE_NAME: 'device-conf.yaml'`。
- [`types/clashTypes.d.ts`](../types/clashTypes.d.ts)：
  - 新增 `ClashTailscaleDeviceConfig`（`{ authKey: string; hostname?: string }`）与 `ClashFileContentOptions`（`{ device?: string }`）。

### 2. Tailscale 服务层 (`src/modules/clash/service/clashTailscaleService.js`)
- 保留现有 `concatTailscale(data)` 逻辑不变；
- 新增 `resolveTailscaleDeviceConfig(device)`：
  1. 校验 `device` 必须为非空字符串（非数组、trim 后非空，且非原型保留键）；
  2. 读取 `path.join(__env.get('clash.path.tailscale'), clashConst.TAILSCALE_DEVICE_FILE_NAME)` 并解析 YAML；
  3. 兼容提取 `parsed.devices` 或顶层 plain object 作为设备映射表；
  4. 查找目标 `device` 配置，归一化提取 `{ authKey, hostname }`；
  5. 任一步骤失败均记录脱敏告警日志并抛出 `__throwMessage('Invalid tailscale device.', -1, 400)`；
- 新增 `applyTailscaleDeviceOverride(yamlContent, deviceConfig)`：
  1. 使用 `yaml.parseDocument(yamlContent)` 解析为保留注释与格式的 AST 文档（保留顶部 `# Update Datetime` 注释块）；
  2. 遍历 `proxies` 序列，定位所有 `type === 'tailscale'` 的节点映射，覆写 `auth-key`（若配置了 `hostname` 则同步覆写 `hostname`）；
  3. 若解析失败或未找到任何 `type === 'tailscale'` 节点，记入 `__log.error` 并抛出 `__throwMessage('Apply tailscale device config failed.', -1, 500)`；
  4. 返回 `doc.toString()`。

### 3. Clash 配置读取服务层 (`src/modules/clash/service/clashService.js`)
- 扩展 `getClashFileContent(fileName = clashConst.LATEST_FILE_NAME, options = {})`：
  - 当 `fileName === clashConst.TAILSCALE_LATEST_FILE_NAME` 时**强制**调用 `resolveTailscaleDeviceConfig(options?.device)` 完成设备参数与映射校验（未传或无效一律直接返回 `400`）；
  - 读取 `latest-tailscale.yaml` 后调用 `applyTailscaleDeviceOverride(content, deviceConfig)` 返回动态覆写后的配置内容。

### 4. 路由层 (`src/api/routes/clashApi.js`)
- `GET /clash/config.yml`：
  - 提取 `const device = req.query?.device;`；
  - 当 `type === 'tailscale'` 时将 `{ device }` 透传至 `getClashFileContent(fileName, type === 'tailscale' ? { device } : undefined)`；
  - 更新接口 JSDoc 注释，注明 `?type=tailscale&device=<name>` 参数行为。

---

## 四、验收与测试 Checklist

- [x] **1.1** 更新 `clashFileNameConst.js` 与 `types/clashTypes.d.ts`，补充 `TAILSCALE_DEVICE_FILE_NAME` (`device-conf.yaml`) 常量与类型声明。
- [x] **1.2** 更新 `clashTailscaleService.js`，实现 `resolveTailscaleDeviceConfig` 与 `applyTailscaleDeviceOverride`（支持 `devices:` 包装及顶层扁平格式、纯字符串与 `{ auth-key, hostname }` 对象格式、原型污染防护与注释保留）。
- [x] **1.3** 更新 `clashService.js` 与 `clashApi.js`，接入 `device` 查询参数，`type=tailscale` 时强制要求传入合法 `device`（未传/非法/未命中一律返回 HTTP 400）。
- [x] **1.4** 新增隔离单元测试 `test/clashTailscaleDevice.test.js`（使用临时目录，不触碰生产配置），覆盖：缺失 `device` 返回 400、字符串/对象设备覆写 `auth-key` 与 `hostname`、头部注释保留、扁平写法兼容、未配置/空值/多值数组/原型键/缺失映射文件返回 400、无 tailscale 节点返回 500 等场景。
- [x] **1.5** 运行 `node --check` 与 `node --test test/clashTailscaleDevice.test.js test/routeAuthAudit.test.js` 确认全部通过。
- [x] **1.6** ~~生产环境配置联调：验证 `/mnt/data/.config/clash/tailscale/device-conf.yaml` 与真实客户端拉取。~~（已废弃并由 [`todo/Todo-Tailscale.md`](./Todo-Tailscale.md) 的 SQLite 动态托管方案取代，相关联调已全部完成）
