# Schedule 定时任务元数据 (`meta`) 规范与快照增强 (node-server 设计文档)

> 本文档记录 `node-server` 为定时任务引入纯声明式元数据 `meta` 的设计方案，配套前端管理页面交互升级设计见 `node-manage/todo/Todo-Schedule.md`。
> **核心原则**：`meta` 为纯展示/分类元数据，仅在 `getSnapshot()` 时透传给管理后台，对 Cron 调度、防重入、重试、协同中止、热重载及优雅停机等核心运转逻辑**零侵入、零影响**。

---

## 一、背景与设计原则

1. **命名采用 `meta` 而非 `schema`**：
   - `meta` 语义聚焦展示标题、职责说明、业务分组、标签与运维提示（与 Vue Router `route.meta` 直觉一致），为将来若需支持“手动触发动态入参校验（`paramsSchema`）”保留清晰扩展空间。
2. **单一事实来源 (Co-location)**：
   - 开发者只在各自的任务定义文件（`defineScheduleJob({ ... })`）中维护元数据，无需跨仓库修改前端硬编码映射表。
3. **前后端样式解耦**：
   - 后端只声明业务语义字段（如 `group: 'anime'`、`tags: ['同步']`），不写具体图标名或 Tailwind 颜色类名；分组视觉样式由 `node-manage` 统一映射，未知分组自动走默认兜底。
4. **向后兼容与零负担兜底**：
   - `meta` 及其所有子字段均为可选；
   - 未显式声明 `meta.group` 时，`Schedule` 加载脚本可根据文件所在子目录自动推断默认分组（如 `src/jobs/schedule/anime/*` -> `'anime'`，根目录 -> `'general'`），显式声明优先；
   - 不在 `meta` 中重复硬编码执行周期文案（避免修改 `yaml` 里的 `cron` 后描述漂移），执行频率仍由前端基于实时 `cron` 字段翻译展示。

---

## 二、类型定义与接口契约

### 1. 分组常量与类型 (`types/scheduleTypes.d.ts` & `src/common/constants/scheduleConst.js`)

```ts
/** 定时任务内置业务分组枚举（支持扩展自定义字符串） */
export type ScheduleJobGroup = 'anime' | 'media' | 'system' | 'integration' | 'general' | (string & {});

/** 定时任务纯展示与交互元数据（不影响任何调度执行逻辑） */
export interface ScheduleJobMeta {
  /** 易读展示标题（推荐中文），缺省时前端回退展示 jobName */
  title?: string;
  /** 一句话职责说明（展示在卡片/列表并参与全文搜索） */
  description?: string;
  /** 所属业务域分组，缺省时按脚本所在子目录自动推断（根目录归为 'general'） */
  group?: ScheduleJobGroup;
  /** 行为特征标签（如 ['同步']、['清理']、['爬虫']、['向量']、['签到']） */
  tags?: string[];
  /** 组内排序权重，数值越小越靠前，默认 100 */
  order?: number;
  /** 手动触发风险/耗时提示（可选，非空时前端触发确认弹窗高亮展示） */
  triggerNotice?: string;
}
```

### 2. `ScheduleJobConfig` 与 `ScheduleJobSnapshot` 扩展

- **`ScheduleJobConfig`** 新增可选字段：
  ```ts
  meta?: ScheduleJobMeta;
  ```
- **`ScheduleJobSnapshot`** 新增标准化后的只读对象 `meta`（所有字段均保证有确定默认值，简化前端空值判断）：
  ```ts
  meta: {
    title: string;           // 默认 ''（前端优先 meta.title || name）
    description: string;     // 默认 ''
    group: ScheduleJobGroup; // 默认按脚本目录推断或 'general'
    tags: string[];          // 默认 []（去重且过滤空白项）
    order: number;           // 默认 100
    triggerNotice: string;   // 默认 ''
  };
  ```
- **`GET /schedule/getJobSnapshots`** 接口路径与响应外层结构完全不变，仅每个任务快照对象新增 `meta` 字段，对旧版客户端完全向后兼容。

---

## 三、后端核心改动点

1. **新增常量文件** `src/common/constants/scheduleConst.js`：
   - 导出 `SCHEDULE_GROUP` 常量（`ANIME: 'anime'`、`MEDIA: 'media'`、`SYSTEM: 'system'`、`INTEGRATION: 'integration'`、`GENERAL: 'general'`），供各任务文件引用，避免手写字符串拼错。
2. **更新类型声明** [types/scheduleTypes.d.ts](file:///home/coder/workspace/.gitea/node-server/types/scheduleTypes.d.ts)：
   - 新增 `ScheduleJobGroup`、`ScheduleJobMeta`、`ScheduleJobSnapshotMeta`；
   - 扩展 `ScheduleJobConfig.meta` 与 `ScheduleJobSnapshot.meta`，确保 `defineScheduleJob()` 获得完整 IDE 自动补全。
3. **增强脚本加载器** [src/common/utils/importUtil.js](file:///home/coder/workspace/.gitea/node-server/src/common/utils/importUtil.js)：
   - `importFolderScripts` 回调追加第 3 个可选参数 `cur.path`：`callback(module, cur.name, cur.path)`（完全兼容所有已有 1~2 参数调用方）。
4. **更新调度器** [src/jobs/scheduleDispatcher.js](file:///home/coder/workspace/.gitea/node-server/src/jobs/scheduleDispatcher.js)：
   - `Schedule.start()` 传入脚本路径，`Schedule.addJob(scheduleConfig, scriptPath)` 仅在 `scheduleConfig.meta?.group` 未显式指定时，从相对 `src/jobs/schedule` 的首级子目录推导 `fallbackGroup`（否则 `'general'`）；
   - `ScheduleJob` 构造函数内做一次 `normalizeMeta(meta, fallbackGroup)` 并保存在私有字段 `#meta`；
   - `ScheduleJob.getSnapshot()` 返回 `meta: { ...this.#meta, tags: [...this.#meta.tags] }`（浅拷贝防外部误改）。
   - `refresh()` / `updateConfig()` / `start()` / `execute()` / `abort()` / `cancel()` / `resume()` 等核心逻辑**一概不读取 `#meta`**，严格保证零运行副作用。

---

## 四、现有 13 个定时任务 `meta` 补全清单（待确认）

| `scheduleKey` | `group` | `title` | `tags` | `order` | `description` | `triggerNotice`（可选） |
|---|---|---|---|---:|---|---|
| `subscribeUpdate` | `anime` | 番剧 RSS 订阅更新 | `['同步', 'RSS']` | 10 | 轮询检查已订阅番剧的 RSS 源更新并入库可下载条目 | — |
| `bangumiImagesSync` | `anime` | Bangumi 封面转存 | `['同步', '存储']` | 20 | 扫描待同步的番组封面图片并转存至 MinIO 对象存储 | — |
| `subjectDiff` | `anime` | 连载番剧信息比对 | `['同步', 'Bangumi']` | 30 | 比对未完结番剧在 Bangumi 上的元数据变更并更新入库 | — |
| `subjectBackfill` | `anime` | 番剧多语言简介回填 | `['回填', 'AI']` | 40 | 批量补全缺失多语言简介的番剧条目信息 | 可能触发批量外部/模型调用，耗时较长 |
| `subscribeVector` | `anime` | 订阅番剧语义向量回填 | `['回填', '向量']` | 50 | 为缺失向量特征的订阅番剧生成 Embedding 并写入 Qdrant | 批量计算向量，耗时较长 |
| `biliveStreamAutoSync` | `media` | B站直播流转存同步 | `['同步', '直播']` | 10 | 同步 B站直播间推流状态、录制任务进度与转存文件 | — |
| `mediaCrawl` | `media` | 媒体源定时爬虫 | `['爬虫', '同步']` | 20 | 定时抓取外部媒体源最新内容并同步入库 | 手动触发将立即发起远程抓取，请注意频率 |
| `mediaTagClean` | `media` | 媒体孤儿标签清理 | `['清理', '数据库']` | 30 | 清理 `video_tag_map` 脏映射及无视频引用的孤儿标签 | — |
| `storageSummary` | `system` | 存储占用维度汇总 | `['统计', '存储']` | 10 | 汇总对象存储与本地存储各分类容量占用并归档入库 | — |
| `ipBlockerClean` | `system` | IP 拦截缓存清理 | `['清理', '安全']` | 20 | 清理超出统计窗口的访问记录与已过期解封的 IP 缓存 | — |
| `magicBookChangelogClean` | `system` | Magic Book 流水修剪 | `['清理', '数据库']` | 30 | 清理保留 7 天之前的 Magic Book 增量同步变更流水 | — |
| `clashSubscribe` | `integration` | Clash 订阅节点更新 | `['同步', '代理']` | 10 | 从远程订阅源拉取最新代理节点配置并刷新缓存 | — |
| `kuroGameSign` | `integration` | 库洛游戏自动签到 | `['签到', '通知']` | 20 | 为所有已绑定 Token 的库洛账户执行每日签到并推送通知 | 将立即为全部已绑定账号执行签到 |

> 注：顺手修正 `subjectBackfillSchedule.js` 顶部误复制自 `subscribeVectorSchedule.js` 的 JSDoc 注释。

---

## 五、实施清单 (Checklist)

- [x] **Step 1**：新建 `src/common/constants/scheduleConst.js`，定义 `SCHEDULE_GROUP` 枚举常量。
- [x] **Step 2**：更新 `types/scheduleTypes.d.ts`，补充 `ScheduleJobGroup`、`ScheduleJobMeta` 及 `ScheduleJobConfig` / `ScheduleJobSnapshot` 类型扩展。
- [x] **Step 3**：更新 `src/common/utils/importUtil.js`，向 `importFolderScripts` 回调透传第 3 参数 `cur.path`。
- [x] **Step 4**：更新 `src/jobs/scheduleDispatcher.js`，实现 `#meta` 归一化、目录分组兜底与 `getSnapshot()` 透传。
- [x] **Step 5**：为 `src/jobs/schedule/` 下全部 13 个任务文件补全 `meta` 属性。
- [x] **Step 6**：验证：
  - [x] `node --check` 校验全部修改文件；
  - [x] 单元测试验证：有 `meta` 正常输出、无 `meta` 按目录自动推断 `group`、tags 去重、核心调度与热更新逻辑无回归。
