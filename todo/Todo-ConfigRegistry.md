# `node-server` Code-First 分域配置注册表、自动体检与参考文档生成方案

> **文档状态**：已完成并线上部署验收（Phase 0 ~ Phase 3 全部落地，线上 `ops_get_config_audit` 实测 `140/146` 项生效、`0 errors / 0 warnings / 0 unknown keys`，敏感字段全量脱敏）。  
> 本文档规划 `node-server` 配置体系的收拢与治理方案：复用项目既有的 **`zod` (v4)** 与 **`ContextSubscribe` / `K8SApplicationContext`** 机制，建立**分域声明、统一聚合、启动与热重载自动体检、自动生成参考文档与脱敏只读诊断**的轻量级配置治理底座，彻底消除配置拼写静默失效、默认值多处分叉与热更新边界不清的问题。

---

## 一、背景与已排查出的现存痛点

当前 `node-server` 中存在 **103 处** `__env.get` / `__env.getEvaluate` 分散调用，并叠加 4 层配置覆盖：
`application.yaml` → `application-main.yaml` → `application-dev.yaml` → K3s ConfigMap（[`k3s-deployments/node-server/extra-config.yaml`](../../k3s-deployments/node-server/extra-config.yaml)）。

在全库巡检中已暴露出 **6 项真实配置与上下文缺陷（均已顺手修复）**：

| # | 位置 | 现存缺陷 | 修复状态 |
| :--- | :--- | :--- | :--- |
| 1 | [`resource/application-main.yaml`](../resource/application-main.yaml) (`schedule.mediaCrawl`) | `cron` 拼写为 `corn`，导致定时表达式被静默忽略 | 已修复为 `cron` |
| 2 | [`resource/application-main.yaml`](../resource/application-main.yaml) (`rss.awaitRssUpdating`) | `/anime/suject/update.fin` 少写 `b`（实际路由为 `/anime/subject/update.fin`），导致并发写保护过滤器未命中 | 已修复为 `/anime/subject/update.fin` |
| 3 | [`resource/application-main.yaml`](../resource/application-main.yaml) (`rss.episodeMatches`) | `.*?[S[1-9]{1}E([0-9]{1,4}(\.5)?)(v[0-3])?].*` 遗漏方括号转义 `\[` / `\]`，成为错误字符集正则 | 已修复为 `.*?\[S[1-9]{1}E([0-9]{1,4}(\.5)?)(v[0-3])?\].*` |
| 4 | [`k3s-deployments/node-server/extra-config.yaml`](../../k3s-deployments/node-server/extra-config.yaml) (`down-stream.bge-m3`) | 线上 ConfigMap 配的是旧键 `url`，而 [`bgeM3AgentService.js`](../src/modules/agent/service/bgeM3AgentService.js) 读取 `baseURL` | 已直接将配置修正为 `baseURL`（并清理 `application-dev.yaml` 中冗余的 `url`），代码不保留旧键兼容 |
| 5 | [`src/core/instance/ipBlocker.js`](../src/core/instance/ipBlocker.js) | `blockTime` 代码兜底写成 `1000 * 60 * 6 * 24`（2.4h，少一个 0），与 `initialize` 及 YAML 的 24h 不一致 | 已修正为 `1000 * 60 * 60 * 24` |
| 6 | [`src/core/context/context.js`](../src/core/context/context.js) | `getProperty(key, defaultValue)` 在未命中配置时把调用方的 `defaultValue` 写入 LRU 缓存，且缓存命中时直接返回原对象引用未深拷贝 | 已改为哨兵 `CACHE_NOT_FOUND` 缓存 + 命中时统一 `tryClone` |

上述 6 类问题有一个共同根因：**配置项没有 Code-First 的元数据/Schema 定义，也没有加载期与热重载期的自动校验**。

---

## 二、设计目标与核心原则

1. **沿用仓库既有 Code-First 范式**：与 `roleConst.js`、`permissionConst.js`、`defineScheduleJob({ meta })` 一脉相承——代码即配置说明书与校验规则的唯一真相源。
2. **分域声明，拒绝大泥球**：按业务域拆分 Schema 模块，由统一注册表聚合，新增业务只改本域文件，不维护千行巨型配置清单。
3. **零新依赖，100% 向下兼容**：直接复用 `package.json` 已有的 `zod` 与 `mathjs`；既有 `__env.get` / `__env.getEvaluate` 全部零破坏继续运行，按领域渐进迁移。
4. **体检默认「只告警不阻断」**：启动期与 K3s ConfigMap 热重载时执行全量巡检，未知键、类型偏差、正则语法错、表达式非法立即输出结构化 `__log.warn` 并可选推送 `SYSTEM_CONFIG` 通知，**绝不因非致命配置偏差导致线上 Pod 崩溃循环**。
5. **敏感项原生脱敏**：所有密钥、密码、私钥、Token 字段显式标记 `sensitive: true`，任何诊断日志、API 或 MCP 视图自动掩码为 `***`。

---

## 三、详细架构设计

### 1. 目录与模块划分

```text
node-server/
├── src/
│   └── common/
│       └── config/
│           ├── defineConfigSection.js          # 域配置声明辅助器（封装元数据 + Zod Schema）
│           ├── configRegistry.js               # 聚合各域 Schema，提供校验、未知键扫描、脱敏视图与文档导出
│           ├── configAuditService.js           # 启动期 & K3s ConfigMap 热重载体检钩子（日志 + 通知）
│           └── schemas/                        # 分域配置声明（渐进补充）
│               ├── coreSchema.js               # profiles / logger / server / sqlite / redis / axios
│               ├── apiSchema.js                # api (requestBodyLimit / defaultSecret / tokenBucket / ipBlocker / apiDisabled / filterDisabled / allowHosts)
│               ├── authSchema.js               # auth / crypto / totp / account.avatar
│               ├── storageSchema.js            # minio / qdrant / ssh / aria2 / qbit
│               ├── scheduleSchema.js           # schedule / sse / socket / mcp
│               ├── aiSchema.js                 # down-stream (bge-m3 / sakura / qwen)
│               └── businessSchema.js           # rss / bangumi / media / bilive / clash / crawl / statistics / wakeOnLan
├── scripts/
│   └── generateConfigDocs.js                   # 一键根据 configRegistry 生成 docs/CONFIG_REFERENCE.md
├── docs/
│   └── CONFIG_REFERENCE.md                     # 自动生成的全站配置项参考手册（带热更新/敏感/默认值说明）
└── test/
    └── configRegistry.test.js                  # 覆盖类型校验、表达式/正则校验、未知键检出、脱敏掩码与文档生成
```

### 2. 分域配置声明规范 (`defineConfigSection`)

每个配置域通过 `defineConfigSection` 声明本域的根前缀与字段定义，兼顾 **Zod 强校验** 与 **运维可读元信息**：

```javascript
// 示例：src/common/config/schemas/authSchema.js
import { z } from 'zod';
import { defineConfigSection } from '../defineConfigSection.js';

export default defineConfigSection({
    id: 'account',
    title: '账号与头像配置',
    prefix: 'account',
    fields: {
        'avatar.bucket': {
            schema: z.string().min(1).default('avatar'),
            description: '用户头像存储目标 MinIO Bucket 名称',
            hotReload: true,
            sensitive: false
        },
        'avatar.maxBytes': {
            schema: z.number().int().positive().max(2 * 1024 * 1024).default(262144),
            description: '单张头像文件体积硬上限（字节，默认 256KB）',
            hotReload: true,
            sensitive: false
        },
        'avatar.minDimension': {
            schema: z.number().int().min(8).default(16),
            description: '头像最小宽高（像素）',
            hotReload: true,
            sensitive: false
        },
        'avatar.maxDimension': {
            schema: z.number().int().max(2048).default(512),
            description: '头像最大宽高（像素）',
            hotReload: true,
            sensitive: false
        }
    }
});
```

#### 字段元数据标准属性

| 属性 | 类型 | 说明 |
| :--- | :--- | :--- |
| `schema` | `z.ZodType` | Zod 类型、范围校验与**唯一默认值**（通过 `.default(...)` 声明） |
| `description` | `string` | 中文业务含义、单位（ms / bytes / seconds / cron）与示例 |
| `hotReload` | `boolean` | 修改 K3s ConfigMap 后是否支持热生效（`true` = 走了 `ContextSubscribe` 或动态读取；`false` = 仅启动期读取，变更需重启 Pod） |
| `sensitive` | `boolean` | 是否为敏感凭据（密码、JWT 密钥、AES Key/IV、SSH 私钥、API Key/Token），默认 `false` |
| `evaluator` | `boolean` | 可选，标记该项允许使用 `mathjs` 表达式字符串（如 `2 * 1024 * 1024`），校验时先求值再过 Zod 数字校验 |
| `regexList` | `boolean` | 可选，标记该项为正则字符串数组（如 `rss.episodeMatches`、`api.ipBlocker.blockIgnore`），自动校验每项 `new RegExp(item)` 合法性 |
| `deprecated` | `string` | 可选，标记废弃项与替代键名（如 `down-stream.bge-m3.url` → 建议迁至 `baseURL`） |
| `dynamicChildren` | `boolean` | 可选，允许其下包含动态子键（如 `sqlite.db.<dbName>`、`schedule.<jobName>`、`ssh.<hostAlias>`），未知键巡检仅校验已知子属性（如 `schedule.*.cron` / `enable`） |

### 3. 核心能力设计 (`configRegistry.js` & `configAuditService.js`)

#### 3.1 统一体检引擎 `auditConfigSnapshot(snapshot)`
接收 `context.getSnapshot()`，输出结构化体检报告：
```javascript
{
    ok: boolean, // errors.length === 0
    checkedAt: string,
    stats: { registeredCount, presentCount, errorCount, warningCount, unknownKeyCount },
    errors: [
        // { key, message, valueMasked } -> 类型错误、表达式求值失败、非法正则
    ],
    warnings: [
        // { key, reason: 'unknown_key' | 'deprecated' | 'missing_recommended', message }
    ]
}
```
- **未知键巡检策略**：
  - 递归扁平化配置快照的键路径，与已注册的 `fields` 及 `dynamicChildren` 白名单比对；
  - 对 `schedule.<jobName>` 下的子属性（仅允许 `enable`、`cron`）强制做精确拼写检查 → 类似 `corn` 会被瞬间揪出；
  - 对暂未纳入注册表的顶层域（渐进迁移期），标记为 `unregistered_section` 忽略或仅在 `debug` 提示，避免噪音。

#### 3.2 启动期与 K3s 热重载自动挂载
- **冷启动阶段**（[`src/support.js`](../src/support.js) / [`src/application.js`](../src/application.js) 完成 `__env` 初始化后）：执行 `runConfigAudit({ trigger: 'startup' })`；
- **K3s ConfigMap 热重载阶段**（[`src/core/context/k8sContext.js`](../src/core/context/k8sContext.js) `CONFIG_UPDATED` 回调内）：在 `refreshContext()` 之后执行 `runConfigAudit({ trigger: 'k3s-reload' })`；
- **通知策略**：
  - 全部通过：仅打印一行 `__log.info('[ConfigAudit] Passed (...)')`；
  - 存在 `errors` 或高风险 `unknown_key`：打印清晰的结构化 `__log.warn`，并在 `k3s-reload` 或生产环境推送一条 `event: 'system-config'`、`extra.action: 'config-audit-warning'` 的告警通知（**绝不中断服务或阻断启动**，且报告中敏感字段值一律掩码）。

#### 3.3 旁路治理边界（不侵入业务运行时读取）
- `src/common/config/` 定位为**纯旁路治理层**（只读体检、参考文档生成、脱敏诊断视图），不接管业务代码的配置读取；
- 业务代码继续直接使用直观的 `__env.get(key, defaultValue)` / `__env.getEvaluate(key, defaultValue)`，审阅时可一眼看清本地防御性兜底策略；
- Schema 中的 `.default(...)` 仅用于文档展示与诊断视图的参考默认值标注，绝不隐式改变业务运行时行为。

#### 3.4 一键生成配置参考文档 (`scripts/generateConfigDocs.js`)
- 在 `package.json` 新增脚本 `"gen:config-doc": "node ./scripts/generateConfigDocs.js"`；
- 读取 `configRegistry` 全部域定义，自动输出 [`docs/CONFIG_REFERENCE.md`](../docs/CONFIG_REFERENCE.md)：
  - 顶部说明 4 层配置优先级（`application.yaml` < `application-main.yaml` < `application-dev.yaml` < K3s ConfigMap）；
  - 按业务域生成 Markdown 表格：`配置键 (Key)` | `类型` | `默认值` | `热更新` | `敏感` | `说明`；
  - 附带说明「哪些配置变更需要重启 Pod」。

#### 3.5 可选扩展：脱敏配置诊断视图（`ops` MCP / 管理后台）
- 在 `configRegistry.js` 导出 `getSanitizedConfigView(snapshot)`：
  - 将全部 `sensitive: true` 字段（及命中 `/password|secret|token|privateKey|apiKey/i` 的兜底键）自动替换为 `'***'`；
  - 返回按域分组的 `{ key, value, defaultValue, hotReload, sensitive, description, status }` + 最近一次 `auditReport`；
  - 后续可按需接入 `ops` MCP 只读工具（如 `ops_get_config_audit`）或在 `node-manage` 展示，排查线上 ConfigMap 生效状态无需再人工比对多份 YAML。

---

## 四、分阶段实施与验证 Checklist

### Phase 0: 现存配置与上下文缺陷修复（已完成）
- [x] **0.1** 修复 `resource/application-main.yaml` 3 处配置错误：`schedule.mediaCrawl.corn` → `cron`、`rss.awaitRssUpdating` 的 `/anime/suject/update.fin` → `/anime/subject/update.fin`、`rss.episodeMatches` 的 `[S[1-9]...]` → `\[S[1-9]...\]`。
- [x] **0.2** 将 `k3s-deployments/node-server/extra-config.yaml` 中的 `down-stream.bge-m3.url` 直接修正为 `baseURL: http://bge-m3-service.llama.svc.cluster.local`（并清理 `application-dev.yaml` 中冗余的 `url`），保持 `bgeM3AgentService.js` 纯净无旧键兼容。
- [x] **0.3** 修复 `src/core/instance/ipBlocker.js` 的 `blockTime` 代码兜底少写一位 0 的问题（`1000 * 60 * 60 * 24`）。
- [x] **0.4** 修复 `src/core/context/context.js` 的 `getProperty` LRU 缓存哨兵与深拷贝缺陷（防止不同 `defaultValue` 互相污染及外部修改污染缓存）。

### Phase 1: 配置注册表引擎与核心域声明（已完成）
- [x] **1.1** 新增 `src/common/config/defineConfigSection.js`、`configRegistry.js`、`configAuditService.js`，支持 Zod 类型校验、`mathjs` 表达式求值校验、正则数组校验、未知键巡检与敏感字段自动掩码。
- [x] **1.2** 编写首批核心基础设施域 Schema：`coreSchema.js`、`apiSchema.js`、`authSchema.js`、`storageSchema.js`、`scheduleSchema.js`、`aiSchema.js`（覆盖全部高频与高危配置项）。
- [x] **1.3** 将 `runConfigAudit` 挂载到应用冷启动与 `k8sContext.js` ConfigMap 热重载流程（仅告警不阻断）。

### Phase 2: 业务域补齐、文档生成器与单测（已完成）
- [x] **2.1** 补齐 `businessSchema.js`（`rss`、`bangumi`、`media`、`bilive`、`clash`、`crawl`、`statistics`、`wakeOnLan`），完成全量 103 处读取点 100% 覆盖。
- [x] **2.2** 新增 `scripts/generateConfigDocs.js` 与 `npm run gen:config-doc`，生成并提交首版 `docs/CONFIG_REFERENCE.md`。
- [x] **2.3** 编写 `test/configRegistry.test.js`：验证对真实 `application.yaml` + `application-main.yaml` + `application-dev.yaml` + `k3s-deployments/node-server/extra-config.yaml` 合并快照体检 **0 errors、0 unknown keys**，并验证拼写错（如 `corn`）、非法正则、非法表达式及敏感字段脱敏全部按预期命中。

### Phase 3: 可选运维诊断增强（已完成）
- [x] **3.1** 在 `ops` MCP 中新增只读工具 `ops_get_config_audit`（返回脱敏配置摘要与体检报告，严格复用现有内网 + `ops:health:read` 权限）。
