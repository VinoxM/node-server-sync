# Hanime1 爬虫抓取逻辑优化 (待修改记录)

> 创建时间: 2026-12-31
> 适用范围: `src/modules/media/service/crawl/hanime1/`（`index.js`、`callback.js`）
> 关联文件: `src/core/instance/crawlerBrowser.js`、`src/modules/media/service/mediaFilterService.js`、`src/modules/media/service/mediaVideoService.js`、`src/jobs/schedule/mediaCrawlSchedule.js`

> **核心约束**：目标站点有 Cloudflare 校验，**不能**改用 `axios + cheerio` 等轻量 HTTP 抓取方案，必须保留 Puppeteer 浏览器方案。
> 因此优化方向收敛为：**浏览器使用方式优化、重复请求/重复校验合并、正确性修复、可观测性增强**。

---

## 一、现状执行链路（瓶颈分析）

当前为**全串行瀑布**，请求次数随集数线性膨胀：

```
flushURL × N（列表页）
  └─ openURL(goto → networkidle2)                ← 串行，每页 1~5s
       └─ checkVideoFilterRules（每个 URL 调一次，内部重复查 DB & 缓存）
            └─ prepared（去重后的待抓 uniqueId）
                 └─ openURL(/watch?v=uniqueId, getInfo)     ← 串行，每部一页
                      └─ 每集 urlList：
                           ├─ checkVideoCanAdd（DB 查询 ×4）
                           ├─ openURL(/download?v=id, getDownload)  ← 串行，每集一页
                           └─ openURL(href, getTags)                ← 串行，每集又一页
                 └─ createVideo（内部又做一遍 filter/author/exists 校验）
```

**主要成本来源**

| 来源 | 说明 |
| :--- | :--- |
| 串行导航 | 3 个循环层级全部 `await`（`index.js:30`、`:46`、`:51`），无并发 |
| 单页等待过重 | 所有页面固定 `waitUntil: 'networkidle2'`，含广告/popunder 时等待极长 |
| 重复校验 | `checkVideoFilterRules` 每个 flushURL 一次；`checkVideoCanAdd` 与 `createVideo` 重复校验 |
| 页面导航偏多 | tags 无法从 `getInfo` 的 watch 页或 download 页获取（**已确认**），每集仍需独立访问 `/watch?v=<id>`；且 download / tags 各自 `newPage()`，page 创建/销毁成本重复支付 |
| 结果全量后置 | 所有视频抓完才统一 `createVideo`（`index.js:84-91`），中途异常会导致已抓成果全部丢失 |
| 静默失败 | `openURL` 失败返回 `null`，多处 `continue`，无日志无统计，排障困难 |

---

## 二、优化清单（按优先级）

### P0-1 降低单页等待与无效资源开销

**问题**：`crawlerBrowser.openURL` 默认 `waitUntil = 'networkidle2'`、`waitSelector = 'body'`（`crawlerBrowser.js:202-206`）。`body` 选择器几乎无意义，`networkidle2` 在有广告脚本的页面上会额外等待很长时间。

**建议**：
1. 列表页 / watch 页 / download 页 / tags 统一改为 **`waitUntil: 'domcontentloaded'` + 精准 `waitSelector`**，把「等整个网络空闲」换成「等内容节点出现」：
   - 列表页：`.video-item-container`（或实际候选容器）
   - watch 页：`#playlist-scroll`
   - download 页：`table.download-table` 或 `h3`
   - tags 页：`.video-details-wrapper`
2. **仅在确认不影响 CF 校验前提下**，拦截并 abort 无用资源类型：`image`、`font`、`media`（**禁止 abort `script`/`document`/`xhr`**，否则 Turnstile 挑战无法执行）。
3. 注意：`openURL` 的 `waitSelector` 已在参数里支持，调用侧传入即可，无需改 `crawlerBrowser` 签名；但需补充**失败重试/超时提示**，避免 selector 失效时误判为空结果。

> ⚠️ 若站点存在 Cloudflare 挑战页（`Just a moment...` / `challenge-running`），需在 `waitSelector` 失效时识别并等待挑战通过，而不是直接返回 `null`。

**涉及**：`index.js`（各 `openURL` 调用传 options）、可选 `callback.js`（选择器常量注释）。

---

### P0-2 合并 `checkVideoFilterRules` 调用（减少重复 DB 查询）

**问题**：`index.js:30-40` 在 flushURL 循环里**每个 URL 调一次** `checkVideoFilterRules`；而该函数内部每次都会重新执行 `categoriesRep.selectOneByName`、`getCacheByCategory`、`getMediaPolicyDefaultAllowed`（`mediaFilterService.js:40-55`）。它本身支持批量 `rules`。

**建议**：先收集所有 flushURL 的 rules 并**按 uniqueId 去重**，一次性批量校验，再映射回原顺序。

```js
// 1. 收集阶段：所有列表页的 rules 合并去重
const allRules = new Map(); // uniqueId -> rule
for (const flushURL of flushURLs) {
    const rules = await crawlerBrowser.openURL(flushURL, getCanAdd, OPEN_OPTIONS.list);
    if (!rules) continue;
    for (const rule of rules) {
        if (!rule?.uniqueId) continue;          // 空 uniqueId 必须跳过（见 P1-2）
        if (!allRules.has(rule.uniqueId)) allRules.set(rule.uniqueId, rule);
    }
}
if (allRules.size === 0) return;

// 2. 一次性批量校验
const rules = Array.from(allRules.values());
const result = await checkVideoFilterRules({ category: CATEGORY, rules });

// 3. 过滤出可抓取
const prepared = new Map();
result.forEach((r, i) => {
    if (r.canAdd && !r.downloaded && (ignoreAuthorExists || r.authorExists)) {
        prepared.set(rules[i].uniqueId, rules[i]);
    }
});
```

**涉及**：`index.js:29-40`。

---

### P0-3 复用同一 page 连续跳转（tags 无法合并，已确认）

**已确认结论**：
- tags **无法**合并进 `getInfo` 打开的 watch 页；
- download 页也**没有** tags 节点。

因此「每集单独访问自己的 `/watch?v=<id>` 取 tags」是**必要成本**，无法通过页面合并消除。可优化的只剩「减少 page 生命周期开销」与「减少多余的导航」。

**现状开销**：每集固定 3 次导航（watch=按视频一次、download、tags），且 download / tags 各自 `openURL` → 每次都是 `newPage() → goto → evaluate → close()`，page 创建/销毁与上下文初始化成本被重复支付。

**建议**：
1. **download 与 tags 复用同一 page 连续跳转**：同一 page 上完成 `goto(downloadUrl) → evaluate(getDownload) → goto(href) → evaluate(getTags)`，最后统一关闭。
   - 方式 A：给 `crawlerBrowser` 增加「同页多回调」能力，例如 `openURLsSequentially([{ url, callback }, ...])`，内部复用同一 page 并在 `finally` 统一关闭。
   - 方式 B：本模块内直接 `crawlerBrowser.getBrowser().newPage()` 自行管理 page 生命周期。
   - CF 方面：同 page 复用 Cookie 更自然，有利于保持 `cf_clearance`。
2. **可选：watch 页内若已含 download 链接则省一次导航**：若 `/watch` 页 DOM 内存在 `a[href*='/download']`，可直接解析跳过 download 页。**已实测确认：`/watch` 页不内嵌 download 链接，此优化不可行，保留 download 页导航。**
3. **顺序**：download 与 tags 的先后可调，避免同一 href 重复回跳。

**涉及**：`index.js:46-74`、`callback.js`（`getInfo`/`getTags`/`getDownload`）、可选 `crawlerBrowser.js`。

---

### P1-1 引入受限并发（但必须考虑 CF 限流）

**问题**：三层循环全部串行，抓 10 部 × 5 集 ≈ 10(watch) + 50(download) + 50(tags) 次页面导航，耗时极长。

**建议**：
- 对独立任务（不同视频的 watch 页、不同集的 download/tags）引入**很小的并发度**（`2`，最多 `3`）的并发池，例如 `p-limit` 或自写 `limitConcurrency(list, 2, worker)`，用 `Promise.allSettled` 汇总，单个失败不影响其他。
- **⚠️ Cloudflare 风险**：并发过高容易触发挑战/限流（403/429/1s challenge）。建议：
  - 默认并发度可配置（新增 `crawl.hanime1.concurrency`，默认 `2`）；
  - 单页失败若判定为挑战/限流，**立即降级为串行**并退避；
  - 复用同一个 Browser/Context，保留 `cf_clearance` Cookie；避免每次更换 User-Agent 导致 Cookie 失效。
- 浏览器 page 数量随并发线性增长，注意内存；`DEFAULT_IDLE_TIMEOUT`（5 分钟）已存在，无需额外处理。

**涉及**：`index.js`（并发池）、`crawlerBrowser.js`（可选：暴露 `withPage` / `openURLs`）、配置 schema（可选）。

---

### P1-2 正确性修复（疑似 Bug，建议一并修掉）

1. **空 `uniqueId` 污染 Map**
   - `callback.js:10`：`/.*\?v=([0-9]+)?/.exec(href)?.[1] || ''` → 允许空串。
   - `index.js:37`：`prepared.set(uniqueId, ...)` 用空串作 key，多个空 id 会互相覆盖；`index.js:47` 会拼出 `/watch?v=` 的无效 URL。
   - **修**：`if (!uniqueId) continue;` 过滤，并在 `getCanAdd` 中跳过无 id 的项。

2. **`ignoreAuthorExists` 语义（以现有代码为准，逻辑不改）**
   - 现有逻辑：`index.js:37` → `canAdd && !downloaded && (ignoreAuthorExists || authorExists)`。
   - 语义：
     - `false`（默认）：必须 `authorExists === true` 才抓，即**只抓取「作者已在库中」的视频**，新作者会被跳过；
     - `true`：忽略作者存在性判断，只要 `canAdd && !downloaded` 即抓取（新老作者都抓）。
   - 用途：默认关闭可把抓取范围收敛到已有作者，避免引入大量新作者；开启后等价于按过滤规则全量抓取。
   - **问题只在文字描述**：`src/common/config/schemas/businessSchema.js:527-531` 与 `docs/CONFIG_REFERENCE.md:245` 均写成「是否忽略已存在作者过滤继续抓取」，容易被误解为「跳过已存在作者」。
   - **修**：**不改代码逻辑**，仅更新上述两处描述为准确表述（示例：`false=仅抓取作者已存在的视频；true=不限作者是否已存在`），并在 `index.js:37` 处补一行注释说明。

3. **`href.replaceAll(/watch/g, 'download')` 过宽且脆弱**
   - `index.js:55`：会替换 href 中任意位置（含 query/参数）出现的 `watch`；相对链接也会失效。
   - **修**：用 `new URL(href, BASE_URL)`，仅替换 `pathname`：
     ```js
     function toDownloadUrl(href, baseURL) {
         try {
             const u = new URL(href, baseURL);
             u.pathname = u.pathname.replace(/\/watch\/?$/i, '/download');
             return u.toString();
         } catch { return null; }
     }
     ```

4. **标题去作者前缀区分大小写、只替换一次、符号不匹配**
   - `index.js:64/69`：`title.replace(`[${author}]`, '')` 区分大小写、仅首次、且 `author` 来自 `getInfo`（已剥离符号/emoji），原始 `title` 里的作者名可能带符号，导致前缀残留。
   - **修**：抽一个 `stripAuthorPrefix(title, author)` 工具，复用 `callback.js` 里 `getInfo` 的 `replaceStr` 思路（大小写无关 + 多形态 author：raw / trim / deform）：

     ```js
     function stripAuthorPrefix(title, author) {
         const str = String(title ?? '');
         if (!author) return str.trim();
         const lower = str.toLowerCase();
         const variants = new Set([
             author,
             author.replace(/_/g, ' '),
         ]);
         for (const v of variants) {
             if (!v) continue;
             const token = `[${v.toLowerCase()}]`;
             if (lower.startsWith(token)) return str.slice(token.length).trim();
         }
         return str.trim();
     }
     ```

5. **`uploadTime` 缺省回退 `new Date()`（必要兜底，保留不改）**
   - `index.js:61`：页面结构变动/无日期时 `getDownload` 可能取不到 `uploadTime`，此时只能回退当前时间，否则无值可用。
   - **结论：保持现有回退逻辑不改**。仅建议在回退分支补一条 warn 日志（便于发现站点日期解析失效），以及确认 `getDownload` 拼本地时间（`new Date(year, month-1, day, now.getHours()...)`）的时区语义符合预期。

6. **失败静默丢失**
   - `index.js:49/57`：`openURL` 返回 `null` 时直接 `continue`，无任何日志。
   - **修**：记录 warn（URL + 阶段），并累加失败计数进入通知/统计。

7. **域名/选择器耦合**
   - `callback.js:19/23`：选择器硬编码 `.me/watch?v=`；`index.js` `BASE_URL = 'https://hanimeone.me'`。换域或相对链接会匹配为空。
   - **修**：选择器改为 `a[href*="/watch?v="]`，解析时统一 `new URL(href, BASE_URL)`。

8. **`authorTrim` 正则双转义（已确认并修复）**
   - `callback.js:37`：`author.replace(/\(.*?\)/, '')` 原先匹配的是「字面反斜杠」，本意是去除圆括号 `(...)` 及其内容。
   - **已修**：改为 `author.replace(/\(.*?\)/g, '')`，去除全部圆括号及其内容（已向作者确认）。

---

### P1-3 异常隔离与并发锁

1. **无整体 try/catch**：`flushHanime1` 中段（如 `checkVideoFilterRules`、`createVideo` 前的 DB 调用）抛错会中断整个定时任务，已抓取的 `prepared`/`toSave` 全部丢失。建议：
   - 阶段级 `try/catch`（列表抓取、详情抓取、入库各段独立），失败段落日志并继续；
   - 或整体包一层但保留已完成的 `created` 结果用于通知。
2. **定时任务可能重叠**：`mediaCrawlSchedule.js:9` 默认 `0 14 0/2 * * *`（每 2 小时），若上次未结束会并发重复抓取 → 重复请求 + CF 限流 + 重复入库。建议增加**运行中互斥标记**（模块级 in-flight Promise / Redis 锁 / 调度框架的防重入能力），运行中再次触发直接跳过并日志。
3. **`createVideo` 内部重复校验**：`checkVideoCanAdd`（`index.js:53`）已校验一次，`createVideo`（`mediaVideoService.js:101-118`）又查 category/filter/author/exists。可在 `createVideo` 增加「已校验」可选参数跳过重复校验，或外层只做去重不调用 `checkVideoCanAdd`（依赖内部校验），二选一避免双重 DB 查询。

---

### P1-4 增量入库（边抓边入库）

**现状**：`index.js:44-75` 先把所有 `prepared` 视频的每集信息收集进 `toSave`，等全部抓完才在 `index.js:84-91` 逐条 `createVideo`。中途任何一步抛错/进程被回收，前面已抓取的成果全部丢失。

**可行性**：可以。`createVideo` 自身有幂等保护（`videosRep.selectForExists` 会拦重复），且 `tryCreateVideo` 已做单条错误隔离，因此可以在抓取过程中分批入库。

**建议方案**：抽一个 `flushToSave()`，满足条件时调用：
- 触发时机：`toSave.size >= batchSize`（默认 `5`，可配 `crawl.hanime1.saveBatchSize`），或每个 `prepared` 视频的 `urlList` 处理完后；
- 每次 flush 逐条 `tryCreateVideo`，成功项 push 进 `created`（保持现有通知字段不变），失败项记入 `failed`；
- flush 后清空 `toSave`，但必须新增 `handledIds = new Set()` **永久保留**，以替代原 `toSave.has(id)` 的去重判断；
- 循环结束后再调用一次 `flushToSave()` 兜底。

```js
const toSave = new Map();
const handledIds = new Set();     // 已处理（含已入库/已失败）的 id，flush 清空后仍用于去重
const created = [];
const failed = [];

async function flushToSave() {
    if (toSave.size === 0) return;
    const batch = Array.from(toSave.values());
    toSave.clear();
    for (const videoObj of batch) {
        const flag = await tryCreateVideo(videoObj);
        if (flag) {
            const createdObj = { author: videoObj.author, title: videoObj.title };
            withCover && (createdObj.cover = videoObj.cover);
            created.push(createdObj);
        } else {
            failed.push({ author: videoObj.author, title: videoObj.title });
        }
    }
}

// 循环内
if (handledIds.has(id)) continue;
// ...抓取 download / tags 后
handledIds.add(id);
toSave.set(id, pushObj);
if (toSave.size >= batchSize) await flushToSave();

// 循环结束后
await flushToSave();
```

**注意事项 / 权衡**：
1. **去重必须改**：原 `if (toSave.has(id)) continue` 在 flush 清空后失效，必须用独立 `handledIds`（仅依赖 `checkVideoCanAdd` 的 DB 校验也能防重，但会重复抓 download/tags，不划算）。
2. **`createVideo` 有网络 IO**：内部 `resolveStorageUri` 会对每个 source 调 `isRemoteUrlLargerThanOneMb(uri)`（一次 HEAD 请求），再加多个 DB 写入与任务排期。**在抓取循环里 `await` flush 会拉长整体周期**，且可能与爬虫争抢代理/网络。可选：默认按 `batchSize` 触发摊薄等待；或 flush 不 `await`（后台并行，注意限制并发，结束时统一收口）。
3. **通知策略（结论：保留总结式单条通知，不边抓边通知）**：
   - `pushNotification` 每次直接写库 + `broadcastSSE`，**无聚合/去重/节流**；按批通知（`batchSize` 默认 5）会让一轮抓取产生多条同质卡片，消息列表被刷屏。
   - `media-crawl` 模板本身就是聚合结构（`count` + `videos[]`），单条就能完整展示，拆条无收益。
   - 边抓边通知时 `count` 只是批次量，最终总数/失败数/耗时无法完整表达；且媒体类通知拿到的是碎片信息。
   - 定时任务 2 小时一轮，非强实时场景，几分钟内看到汇总即可。
   - **但必须补：通知需保底发出**——改为增量入库后，若中段抛错，“已入库但无通知”会变成新风险。因此通知应放在 `finally` / 阶段隔离内，只要 `created.length > 0` 就发出，并在 `extra` 带 `failedCount` / `failed`（见 P2-1）。
4. **幂等兜底**：批内部分失败无需额外重试，下一轮定时任务会重新抓到该视频（`checkVideoCanAdd` 仍为 true）。
5. **中途异常收益**：若后半段抓取出错（如 CF 挑战），前半段已入库的数据不会丢。

**涉及**：`index.js:43-91`。

---

### P1-5 中断/协同取消（AbortSignal，复用调度器能力）

**结论**：不自造取消机制，直接接入 `scheduleDispatcher` 已有的协同取消能力（无需新增外部入口）。

- **调度层**：`mediaCrawlSchedule.js` 声明 `abortable: true`，`jobCallback: async (signal) => flushHanime1(signal)`
- **触发入口**（已有）：`POST /schedule/abortJob { jobName: 'mediaCrawl' }`（`scheduleApi.js:71`）、`cancelJob(key, abortRunning=true)`、进程优雅停机 `gracefulShutdown()` 向运行中任务广播中止
- **检查点**（由粗到细）：阶段入口 → `limitConcurrency` 领任务前 → 每集循环 → `runThrottled` 排队/退避等待（`abortableDelay`）
- **浏览器层**：`openURL` / `openURLsSequentially` 支持 `options.signal`，abort 时立即 `page.close()` 打断进行中的 `goto / waitForSelector`（停止延迟从最长 30s 缩短至 ~1s）；失败分类新增 `aborted`（不计入 `fetchFailed`，不调用 `onError`）
- **中止后处理**：`finally` 继续 `flushToSave()` 保存已抓取数据 → 发总结式通知（message 标注已中止，`extra.aborted` / `extra.abortReason`）；统计日志 `stats.aborted=true`
- **附加兜底**：`crawl.hanime1.maxDurationMs`（默认 `0` 不限制），超时由内部 AbortController 自动中止（`stats.deadlineExceeded=true`）
- **语义**：中止 = 停止继续抓取，已入库数据与已排期的 MinIO/aria2 任务不回滚；`createVideo` 已排期任务链、`resolveStorageUri` 的 HEAD 请求不可中断（单次很快，影响可忽略）

**涉及**：`src/jobs/schedule/mediaCrawlSchedule.js`、`hanime1/index.js`、`crawlerBrowser.js`、`businessSchema.js`。

---

### P2-1 可观测性

1. **阶段耗时与计数统计**：flush 结束时输出一条结构化日志，例如：
   `{ flushUrls, listPulled, candidates, prepared, fetchFailed, saved, createFailed, costMs }`。
2. **失败原因聚合**：`tryCreateVideo` 失败只打日志（`index.js:109-116`），建议收集 `{ author, title, reason }` 汇总进通知 `extra` 或单独告警。
3. **通知补全失败信息**：当前成功通知（`index.js:92-106`）不含失败数；建议 `extra` 增加 `failedCount` / `failed`（或单独的 warn 通知）。
4. **`openURL` 失败可诊断**：`crawlerBrowser.openURL` 捕获错误后只打 error 日志并返回 `null`（`crawlerBrowser.js:217-220`），调用方无法区分「超时 / CF 挑战 / selector 不存在」，建议 `openURL` 返回更细的结果或提供可选错误回调。

---

### P2-2 `callback.js` 解析细节

1. `getCanAdd` 中 `fileRenameRegex` 在 `checkRules` 的循环内每次重建（`callback.js:5`）——可提到 `checkRules` 函数顶部创建一次。
   - ⚠️ 注意：`openURL` 回调经 `page.evaluate` 序列化执行，**不能引用模块级外部变量**，所以正则在函数体内创建是必要的，只能从「循环内」提到「函数体内一次」。
2. `getInfo` 中 `urlMatches` 对每个 div 用 `urls.some(...)` 去重是 O(n²)（`callback.js:63`），可改 `Set`（集数不大，收益有限，低优先）。
3. `getInfo` 中 `titleHandler` 为 6 次 `reduce`（`callback.js:44-51`），可合并为单次流水处理。
4. `getDownload` 中 `pickHighestQualityLink` 每次调用重建 6 个正则（`callback.js:84-88`），可提到 `getDownload` 函数体内顶部创建一次（同样受序列化限制，不能放模块级）。
5. `getDownload` 的 `h3`/`.mobile-padding p`/`img.download-image` 选择器缺少空值兜底（`callback.js:101-102`、`123`），`img` 为 null 时 `img.src` 会抛错，建议 `img?.src ?? ''`。

---

## 三、改动清单 (Checklist)

**P0（性能优先）**
- [x] `index.js`：为各 `openURL` 传 `waitUntil: 'domcontentloaded'` + 精准 `waitSelector`（列表/watch/download/tags 分别定义常量）
- [x] `crawlerBrowser.js`（可选）：支持资源拦截（仅 abort `image`/`font`/`media`，保留 JS/Document）
- [x] `index.js`：合并所有 flushURL 的 rules，按 uniqueId 去重后**只调一次** `checkVideoFilterRules`
- [x] `index.js` + `crawlerBrowser.js`：download 与 tags 复用同一 page 连续跳转，减少 page 创建/销毁开销（**tags 无法合并进 watch/download 页，保持每集独立导航**）
- [x] 可选：实测 `/watch` 页是否内嵌 download 链接 —— 已实测确认**没有**内嵌 download 链接，保留 download 页导航

**P1（并发与正确性）**
- [x] `index.js`：为 watch / 每集抓取引入并发池（默认 2，可配置 `crawl.hanime1.concurrency`），`Promise.allSettled` 汇总
- [x] `index.js` + `businessSchema.js`（如需配置项）：并发度配置 + CF 限流降级退避
- [x] `index.js`：`prepared` 跳过空 `uniqueId`；`getCanAdd` 也过滤无 id 项
- [x] `businessSchema.js:527-531` + `docs/CONFIG_REFERENCE.md:245`：更新 `ignoreAuthorExists` 描述以匹配现有代码语义（`false`=仅抓取作者已存在的视频；`true`=不限作者是否已存在），并在 `index.js:37` 补注释（**不改代码逻辑**）
- [x] `index.js`：用 `new URL` 构造 download 链接（仅替换 pathname）
- [x] `index.js`：抽取 `stripAuthorPrefix`（大小写无关、多形态 author）
- [x] `index.js`：保留 `uploadTime` 缺省回退 `new Date()`（不改逻辑），仅在回退分支补 warn 日志
- [x] `index.js`：`openURL` 返回 `null` 时记录 warn（URL + 阶段）
- [x] `callback.js`：选择器去硬编码域名（改 `/watch?v=`）
- [x] `callback.js`：确认并修正 `authorTrim` 正则（`\\(...\\)` 双转义 → `/\(.*?\)/g`）
- [x] `index.js`：阶段级 `try/catch` 隔离 + 定时任务防重入（互斥标记）
- [x] `mediaCrawlSchedule.js`：声明 `abortable: true`，并把调度器 `signal` 传入 `flushHanime1`
- [x] `index.js`：`flushHanime1(signal)` 协取消检查点（`limitConcurrency` 领任务前、每集循环、`runThrottled` 退避）+ 中止后 flush 与通知标记
- [x] `crawlerBrowser.js`：`openURL` / `openURLsSequentially` 支持 `options.signal`（abort 时关闭 page 打断等待），失败分类新增 `aborted`
- [x] `businessSchema.js` + `docs/CONFIG_REFERENCE.md`：新增 `crawl.hanime1.maxDurationMs`（默认 `0` 不限制）
- [x] `index.js`：`toSave` 改为增量 flush（`batchSize` 可配，默认 5），循环内触发 + 结束兜底，不改变最终通知字段
- [x] `index.js`：总结式通知改为 `finally`/阶段隔离内发出，保证中途异常时已入库部分仍有通知（`extra` 补 `failedCount`）
- [x] `index.js`：新增 `handledIds` Set 替代 `toSave.has(id)` 做去重（flush 清空后仍生效）
- [x] `mediaVideoService.js`：消除 `checkVideoCanAdd` 与 `createVideo` 的重复校验

**P2（可观测性与解析细节）**
- [x] `index.js`：flush 结束输出结构化统计（候选/命中/失败/耗时）
- [x] `index.js`：失败入库原因聚合，并纳入通知 `extra`
- [x] `index.js`：通知补全 `failedCount` 等字段
- [x] `crawlerBrowser.js`：区分失败原因返回（超时/CF 挑战/selector 失效）
- [x] `callback.js`：`fileRenameRegex` 提到 `checkRules` 顶部定义一次
- [x] `callback.js`：`getInfo` `urls` 去重改 `Set`
- [x] `callback.js`：`titleHandler` 合并为单次流水
- [x] `callback.js`：`getDownload` 正则提到函数体顶部创建一次
- [x] `callback.js`：`img?.src ?? ''` 空值兜底

**校验**
- [x] `node --check src/modules/media/service/crawl/hanime1/index.js`、`callback.js`（及改动的 service 文件）通过
- [x] 本地手动触发一次 `mediaCrawl`，对比改造前后耗时（记录导航次数、单页耗时）
- [x] 确认 CF 校验在 `domcontentloaded` + 精准 selector 下仍能通过（若遇挑战页需保留 `networkidle2` 或改用挑战识别等待）
- [x] 确认并发 2 下不触发 403/429，且 `cf_clearance` Cookie 复用有效
- [x] 确认入库数据正确：uniqueId、标题（无作者前缀残留）、tags、source、cover、uploadTime
- [x] 确认失败场景（某页 openURL 返回 null）不会中断整个任务且日志可见

### 实施记录（2026-12-31）

**改动文件**
- `src/core/instance/crawlerBrowser.js`：资源拦截（默认 `image/font/media`，强制忽略 `script/document/xhr` 等）、`openURLsSequentially(steps, options)` 同页连续跳转、`openURL` 新增 `timeout` 与 `onError(error, url)`、失败原因分类（`cf-challenge` / `timeout` / `selector` / `unknown`）、`options.signal` 协同中止（abort 时立即关 page 打断进行中的导航/等待）
- `src/modules/media/service/crawl/hanime1/index.js`：整体重构（批量过滤校验、受限并发、CF 挑战降级串行+退避、增量 flush、`handledIds` 去重、总结式通知保底、结构化统计、`flushHanime1(signal)` 协同取消检查点与 `maxDurationMs` 超时兜底）；dev 环境（`__env.isDev()`）下 `flushToSave` 不入库，仅打印待入库对象并计入 `stats.devSkipped`
- `src/jobs/schedule/mediaCrawlSchedule.js`：声明 `abortable: true`，把调度器 `signal` 传入 `flushHanime1`
- `src/modules/media/service/crawl/hanime1/callback.js`：选择器去域名硬编码、空 uniqueId 过滤、正则提升、`Set` 去重、`titleHandler` 合并、`img` 空值兜底、`authorTrim` 正则由 `/\\(.*?\\)/` 修正为 `/\(.*?\)/g`（去圆括号及内容）
- `src/modules/media/service/mediaVideoService.js`：`createVideo(videoObj, executeAsync = true, options = {})` 新增 `options.skipValidate`，跳过重复的过滤规则校验
- `src/common/config/schemas/businessSchema.js`：新增 `crawl.browser.blockResources`、`crawl.hanime1.concurrency`、`crawl.hanime1.saveBatchSize`，修正 `crawl.hanime1.ignoreAuthorExists` 描述
- `docs/CONFIG_REFERENCE.md`：由 `npm run gen:config-doc` 重新生成

**新增配置项（均有代码默认值，可不改部署配置）**
- `crawl.browser.blockResources`：默认 `['image','font','media']`，传 `[]` 关闭拦截
- `crawl.hanime1.concurrency`：默认 `2`（schema 限制 1~5）
- `crawl.hanime1.saveBatchSize`：默认 `5`
- `crawl.hanime1.maxDurationMs`：默认 `0`（不限制），设置后超时自动中止并保留已抓数据

**验证状态 / 待确认**
- 已实测通过（作者验证）：手动触发 `mediaCrawl` 耗时正常、CF 校验在 `domcontentloaded` + 精准 selector 下正常通过、并发 2 不触发 403/429、入库数据正确、失败场景不中断且日志可见
- 已本地验证（缓存 Chrome）：已中止信号下 `openURL/openURLsSequentially` 立即返回；导航中途中止约 0.7s 内返回；`limitConcurrency` 中止后不再领新任务
- 已实测确认：`/watch` 页不内嵌 download 链接，保留 download 页导航
- 待联调：`/abortJob` 与 `/schedule/abortJob` 真实链路

---

## 四、风险与注意事项

1. **Cloudflare 是最核心门槛**：任何「降低等待」或「并发」改动都必须以「不触发挑战」为前提。优先做 **P0-2（批量校验去重）** 和 **P0-3（同 page 连续跳转）**——它们不增加请求量，收益最稳。
2. **禁止在资源拦截中 abort `script`/`document`/`xhr`**，否则 Turnstile 挑战无法完成，页面会空白或卡在挑战页。
3. **并发度起步值取 2**，并保留可配置与降级能力；不要一上来就开大开。
4. **`page.evaluate` 回调序列化限制**：`callback.js` 里的函数无法引用模块级常量/正则，正则必须在函数体内创建（只能从循环内提到函数体顶部）。
5. **tags 无法合并（已确认）**：`getInfo` 的 watch 页与 download 页均无法提供完整 tags，每集仍需独立访问 `/watch?v=<id>` 取 tags；后续不要重复尝试把 tags 合并进这两类页面。
6. **保持 User-Agent 一致**：不要为不同 page 随机 UA，否则 Cookie（含 `cf_clearance`）与 UA 绑定失效。
7. **改动分批验证**：建议按 P0 → P1 → P2 分批提交，每批后跑一次真实抓取对比日志与耗时，便于定位是「CF 挑战」还是「代码逻辑」导致的问题。
8. **增量入库会与爬取争抢 IO**：`createVideo` 内部对每个 source 有一次 HEAD（`isRemoteUrlLargerThanOneMb`），建议按批触发（`batchSize`）而非逐条触发，并避免与并发爬取叠加导致 CF 限流。
