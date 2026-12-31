import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from "#modules/notification/constants/notificationConst.js";
import { crawlerBrowser } from "#core/instance/crawlerBrowser.js";
import { checkVideoFilterRules } from "#modules/media/service/mediaFilterService.js";
import { getCrawlPushNotificationWithCover, getEnableCrawlPushNotification } from "#modules/media/service/mediaOptionsService.js";
import { checkVideoCanAdd, createVideo } from "#modules/media/service/mediaVideoService.js";
import { getCanAdd, getDownload, getInfo, getTags } from "./callback.js";

const CATEGORY = 'Hanime1';
const BASE_URL = 'https://hanimeone.me';

/** 抓取并发度默认值（Cloudflare 站点不要开太大，可由 crawl.hanime1.concurrency 覆盖） */
const DEFAULT_CONCURRENCY = 2;
/** 增量入库批次大小默认值（可由 crawl.hanime1.saveBatchSize 覆盖） */
const DEFAULT_SAVE_BATCH_SIZE = 5;

/**
 * 各页面等待策略：等 DOM 就绪 + 等待业务节点出现，替代 networkidle2 的全网络空闲等待
 * 若站点出现 Cloudflare 挑战页，等待业务节点会自然等到挑战通过后再继续
 */
const PAGE_OPTIONS = {
    list: { waitUntil: 'domcontentloaded', waitSelector: '.video-item-container' },
    watch: { waitUntil: 'domcontentloaded', waitSelector: '#playlist-scroll' },
    download: { waitUntil: 'domcontentloaded', waitSelector: 'table.download-table, h3' },
    tags: { waitUntil: 'domcontentloaded', waitSelector: '.video-details-wrapper' },
};

/** 运行中标记：避免定时任务重叠触发导致重复抓取与 Cloudflare 限流 */
let running = false;

/** 命中 Cloudflare 挑战后自动降级为串行执行的退避时长（毫秒） */
const CF_BACKOFF_MS = 3000;
/** 本轮是否已命中 Cloudflare 挑战：命中后剩余请求一律串行 + 退避 */
let cfChallengeHit = false;
/** 降级后的串行队列 */
let serialQueue = Promise.resolve();

/**
 * 命中 Cloudflare 挑战标记
 * @param {{ type?: string }} error - 浏览器层返回的错误信息
 */
function markChallenge(error) {
    if (error?.type === 'cf-challenge') cfChallengeHit = true;
}

/**
 * 降级执行器：未命中挑战时直接执行；命中挑战后改为串行并退避，避免继续放大请求压力
 * @template T
 * @param {() => Promise<T>} task - 待执行任务
 * @param {AbortSignal} [signal] - 协同中止信号
 * @returns {Promise<T|null>} 已中止时返回 null
 */
async function runThrottled(task, signal) {
    if (signal?.aborted) return null;
    if (!cfChallengeHit) return task();
    const previous = serialQueue;
    let release;
    serialQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
        if (signal?.aborted) return null;
        await abortableDelay(CF_BACKOFF_MS, signal);
        if (signal?.aborted) return null;
        return await task();
    } finally {
        release();
    }
}

/**
 * 可被 AbortSignal 打断的延时
 * @param {number} ms - 延时毫秒数
 * @param {AbortSignal} [signal] - 协同中止信号
 * @returns {Promise<void>}
 */
function abortableDelay(ms, signal) {
    return new Promise(resolve => {
        if (signal?.aborted) { resolve(); return; }
        let timer = null;
        const finish = () => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            resolve();
        };
        timer = setTimeout(finish, ms);
        signal?.addEventListener('abort', finish, { once: true });
    });
}

/**
 * 创建本轮抓取的中止信号：转发外部 AbortSignal，并按 crawl.hanime1.maxDurationMs 追加超时中止
 * @param {AbortSignal} [externalSignal] - 外部中止信号
 * @returns {{ signal: AbortSignal, deadlineExceeded: () => boolean, dispose: () => void }}
 */
function createCrawlDeadline(externalSignal) {
    const controller = new AbortController();
    let deadlineTimer = null;
    let exceeded = false;
    const forwardAbort = () => controller.abort(externalSignal.reason);
    if (externalSignal?.aborted) {
        controller.abort(externalSignal.reason);
    } else {
        externalSignal?.addEventListener('abort', forwardAbort, { once: true });
    }
    const maxDurationMs = Number(__env.get('crawl.hanime1.maxDurationMs', 0)) || 0;
    if (maxDurationMs > 0) {
        deadlineTimer = setTimeout(() => {
            exceeded = true;
            controller.abort(new Error(`Crawl exceeded max duration ${maxDurationMs}ms.`));
        }, maxDurationMs);
    }
    return {
        signal: controller.signal,
        deadlineExceeded: () => exceeded,
        dispose: () => {
            if (deadlineTimer) clearTimeout(deadlineTimer);
            externalSignal?.removeEventListener('abort', forwardAbort);
        }
    };
}

/**
 * 爬取 Hanime1 最新视频并增量入库
 * @param {AbortSignal} [signal] - 协同中止信号（调度器 /abortJob、优雅停机等触发）
 */
export async function flushHanime1(signal) {
    if (running) {
        __log.warn(`[Crawl Hanime1] Previous crawl is still running, skip this round.`);
        return;
    }
    running = true;
    cfChallengeHit = false;

    // 协同取消：转发外部 AbortSignal，并结合 crawl.hanime1.maxDurationMs 的最长运行时长兜底
    const deadline = createCrawlDeadline(signal);
    const abortSignal = deadline.signal;

    const startedAt = Date.now();
    const stats = { flushUrls: 0, listed: 0, prepared: 0, scraped: 0, saved: 0, createFailed: 0, fetchFailed: 0, devSkipped: 0, aborted: false, deadlineExceeded: false, abortReason: undefined };
    const created = [];
    const failed = [];
    const handledIds = new Set();
    const toSave = new Map();
    let enablePush = false;
    let withCover = false;

    // 增量入库：按批把 toSave 写入数据库；handledIds 永久保留用于跨批去重
    const flushToSave = async () => {
        if (toSave.size === 0) return;
        const batch = Array.from(toSave.values());
        toSave.clear();
        const isDev = __env.isDev();
        for (const videoObj of batch) {
            // dev 环境不入库，仅打印待入库对象，避免污染本地数据库
            if (isDev) {
                stats.devSkipped++;
                __log.info(`[Crawl Hanime1][DEV] Skip create video [${videoObj.author} - ${videoObj.title}]`, JSON.stringify(videoObj, null, 2));
                continue;
            }
            const { id, reason } = await tryCreateVideo(videoObj);
            if (id) {
                stats.saved++;
                const createdObj = { author: videoObj.author, title: videoObj.title };
                withCover && (createdObj.cover = videoObj.cover);
                created.push(createdObj);
            } else {
                stats.createFailed++;
                failed.push({ author: videoObj.author, title: videoObj.title, reason });
            }
        }
    };

    try {
        const concurrency = resolvePositiveInt(__env.get('crawl.hanime1.concurrency', DEFAULT_CONCURRENCY), DEFAULT_CONCURRENCY);
        const batchSize = resolvePositiveInt(__env.get('crawl.hanime1.saveBatchSize', DEFAULT_SAVE_BATCH_SIZE), DEFAULT_SAVE_BATCH_SIZE);
        const ignoreAuthorExists = __env.get('crawl.hanime1.ignoreAuthorExists', false);
        enablePush = await getEnableCrawlPushNotification();
        withCover = await getCrawlPushNotificationWithCover();

        const flushURLs = buildFlushUrls();
        stats.flushUrls = flushURLs.length;
        if (__isEmptyArray(flushURLs)) {
            __log.warn(`[Crawl Hanime1] No pull URL available.`);
            return;
        }

        // 1. 列表页抓取（受限并发）并合并去重，随后只做一次批量过滤规则校验
        const listRules = await limitConcurrency(flushURLs, concurrency, async flushURL => {
            return runThrottled(() => crawlerBrowser.openURL(flushURL, getCanAdd, {
                ...PAGE_OPTIONS.list,
                signal: abortSignal,
                onError: (error) => {
                    stats.fetchFailed++;
                    markChallenge(error);
                    __log.warn(`[Crawl Hanime1] Open list page failed(${error.type}): ${flushURL}`, error.message);
                }
            }), abortSignal);
        }, abortSignal);
        if (abortSignal.aborted) return;
        const allRules = new Map();
        for (const rules of listRules) {
            if (!Array.isArray(rules)) continue;
            for (const rule of rules) {
                if (!rule?.uniqueId || allRules.has(rule.uniqueId)) continue;
                allRules.set(rule.uniqueId, rule);
            }
        }
        stats.listed = allRules.size;
        if (allRules.size === 0) {
            __log.info(`[Crawl Hanime1] No candidate video found.`);
            return;
        }
        const ruleList = Array.from(allRules.values());
        const filterResults = await checkVideoFilterRules({ category: CATEGORY, rules: ruleList });
        const prepared = new Map();
        for (let i = 0; i < ruleList.length; i++) {
            const { canAdd, downloaded, authorExists } = filterResults?.[i] ?? {};
            // 语义：ignoreAuthorExists=false 时仅抓取作者已存在的视频；true 时不限作者是否已存在
            if (canAdd && !downloaded && (ignoreAuthorExists || authorExists)) {
                prepared.set(ruleList[i].uniqueId, ruleList[i]);
            }
        }
        stats.prepared = prepared.size;
        if (prepared.size === 0) {
            __log.info(`[Crawl Hanime1] No need to crawl videos after filter.`);
            return;
        }
        __log.info(`[Crawl Hanime1] Get can add videos:`, prepared.size);
        if (abortSignal.aborted) return;

        // 2. 候选视频详情抓取（受限并发），每集 download + tags 复用同一 page 顺序跳转
        const skipInside = __env.get('crawl.hanime1.skipInside', false);
        const skipDance = __env.get('crawl.hanime1.skipDance', false);
        await limitConcurrency(Array.from(prepared.values()), concurrency, async ({ uniqueId }) => {
            if (abortSignal.aborted) return;
            const fullURL = buildFullUrl(BASE_URL, `/watch?v=${uniqueId}`);
            const info = await runThrottled(() => crawlerBrowser.openURL(fullURL, getInfo, {
                ...PAGE_OPTIONS.watch,
                signal: abortSignal,
                callbackArgs: [skipInside, skipDance],
                onError: (error) => {
                    stats.fetchFailed++;
                    markChallenge(error);
                    __log.warn(`[Crawl Hanime1] Open watch page failed(${error.type}): ${fullURL}`, error.message);
                }
            }), abortSignal);
            if (!info) return;
            const { urlList, author, playlist } = info;
            for (const { href, id } of urlList) {
                if (abortSignal.aborted) return;
                if (!id || handledIds.has(id)) continue;
                handledIds.add(id);
                const { canAdd } = await checkVideoCanAdd({ category: CATEGORY, author, uniqueId: id });
                if (!canAdd) continue;
                const downloadUrl = toDownloadUrl(href, BASE_URL);
                if (!downloadUrl) {
                    __log.warn(`[Crawl Hanime1] Build download url failed: ${href}`);
                    continue;
                }
                // tags 无法从 watch/download 页获取，仍需每集独立访问 /watch 页；与 download 复用同一 page 顺序跳转
                const batch = await runThrottled(() => crawlerBrowser.openURLsSequentially([
                    { url: downloadUrl, callback: getDownload, ...PAGE_OPTIONS.download },
                    { url: href, callback: getTags, ...PAGE_OPTIONS.tags },
                ], {
                    signal: abortSignal,
                    onError: (error, url) => {
                        stats.fetchFailed++;
                        markChallenge(error);
                        __log.warn(`[Crawl Hanime1] Open video page failed(${error.type}): ${url}`, error.message);
                    }
                }), abortSignal);
                if (!batch) return;
                const [download, tags] = batch;
                if (!download || !download.href) continue;
                const { title, cover } = download;
                const downloadHref = Array.isArray(download.href) ? download.href : [{ url: download.href, title: download.title }];
                if (!download.uploadTime) {
                    __log.warn(`[Crawl Hanime1] Upload time not found, fallback to now. id=${id}`);
                }
                // 页面取不到日期时回退当前时间（必要兜底，保留）
                const uploadTime = download.uploadTime ? new Date(download.uploadTime) : new Date();
                const pushObj = {
                    uniqueId: id,
                    title: stripAuthorPrefix(title, author),
                    category: CATEGORY,
                    author,
                    uploadTime,
                    tags: Array.isArray(tags) ? tags : [],
                    source: downloadHref.map(({ url, title: sourceTitle }) => ({
                        url,
                        title: stripAuthorPrefix(sourceTitle ?? '', author)
                    })),
                    cover,
                    playlistTitle: playlist
                };
                toSave.set(id, pushObj);
                stats.scraped++;
                if (toSave.size >= batchSize) await flushToSave();
            }
        }, abortSignal);
        await flushToSave();
    } catch (error) {
        if (abortSignal.aborted) {
            __log.warn(`[Crawl Hanime1] Crawl aborted with error caught:`, error?.message ?? error);
        } else {
            __log.error(`[Crawl Hanime1] Crawl failed.`, error?.message ?? error);
        }
    } finally {
        // 保底：即使中途异常或中止，也要把已抓取的数据入库并发送总结式通知
        try {
            await flushToSave();
        } catch (error) {
            __log.error(`[Crawl Hanime1] Flush pending videos failed.`, error?.message ?? error);
        }
        running = false;
        deadline.dispose();
        if (abortSignal.aborted) {
            stats.aborted = true;
            stats.deadlineExceeded = deadline.deadlineExceeded();
            const reason = abortSignal.reason;
            stats.abortReason = reason instanceof Error ? reason.message : (reason ? String(reason) : undefined);
        }
        const costMs = Date.now() - startedAt;
        if (stats.aborted) {
            __log.warn(`[Crawl Hanime1] Crawl aborted${stats.deadlineExceeded ? ' by max duration' : ''}.`, { ...stats, costMs });
        } else {
            __log.info(`[Crawl Hanime1] Crawl finished.`, { ...stats, costMs });
        }
        if (created.length > 0 && enablePush) {
            try {
                __log.info(`[Crawl Hanime1] Created videos:`, created.length);
                await pushNotification({
                    event: NOTIFICATION_EVENT.MEDIA_CRAWL,
                    title: 'Hanime1 视频抓取入库',
                    message: stats.aborted ? `抓取被中止，已成功入库 ${created.length} 部新视频` : `成功抓取并入库 ${created.length} 部新视频`,
                    extra: {
                        source: 'hanime1',
                        action: 'created',
                        level: NOTIFICATION_LEVEL.SUCCESS,
                        count: created.length,
                        videos: created,
                        failedCount: failed.length,
                        failed,
                        aborted: stats.aborted,
                        abortReason: stats.abortReason
                    }
                }, 'CrawlService');
            } catch (error) {
                __log.error(`[Crawl Hanime1] Push notification failed.`, error?.message ?? error);
            }
        }
    }
}

async function tryCreateVideo(video) {
    try {
        // 调用前已通过 checkVideoCanAdd 校验，跳过 createVideo 内部的过滤规则重复校验
        const { id } = await createVideo(video, true, { skipValidate: true });
        return { id };
    } catch (e) {
        const reason = e?.message ?? e?.msg ?? String(e);
        __log.error(`[Crawl Hanime1] Try create video[${video.author} - ${video.title}] failed.`, reason);
        return { id: null, reason };
    }
}

/**
 * 组装本轮需要抓取的列表页 URL 集合
 * @returns {string[]}
 */
function buildFlushUrls() {
    const flushURLSet = new Set();
    const flushPaths = [
        '/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%82%B3', // 最新上傳
        '/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%B8%82', // 最新上市
    ];
    flushPaths.push(...__env.get('crawl.hanime1.flushPath', []));
    flushPaths.forEach(path => {
        const fullURL = buildFullUrl(BASE_URL, path);
        fullURL && flushURLSet.add(fullURL);
    });
    return Array.from(flushURLSet);
}

/**
 * 受限并发执行器：按指定并发度执行任务并保持结果顺序，单个任务异常不影响其他任务
 * @template T, R
 * @param {T[]} items - 待处理项
 * @param {number} limit - 最大并发数
 * @param {(item: T, index: number) => Promise<R>} worker - 单任务处理函数
 * @param {AbortSignal} [signal] - 协同中止信号，中止后不再领取新任务
 * @returns {Promise<Array<R|null>>}
 */
async function limitConcurrency(items, limit, worker, signal) {
    const results = new Array(items.length).fill(null);
    let cursor = 0;
    const concurrency = Math.max(1, Math.min(limit, items.length));
    const runners = Array.from({ length: concurrency }, async () => {
        while (cursor < items.length) {
            if (signal?.aborted) break;
            const index = cursor++;
            try {
                results[index] = await worker(items[index], index);
            } catch (error) {
                results[index] = null;
                if (signal?.aborted) break;
                __log.error(`[Crawl Hanime1] Task failed:`, error?.message ?? error);
            }
        }
    });
    await Promise.all(runners);
    return results;
}

/**
 * 由 watch 链接安全构造 download 链接（仅替换 pathname，避免误伤 query 中的 watch 字样）
 * @param {string} href - watch 页面链接或相对路径
 * @param {string} baseURL - 基础域名
 * @returns {string|null}
 */
function toDownloadUrl(href, baseURL) {
    try {
        const url = new URL(href, baseURL);
        if (!/\/watch(?:\/|$)/i.test(url.pathname)) return null;
        url.pathname = url.pathname.replace(/\/watch(?=\/|$)/i, '/download');
        return url.toString();
    } catch {
        return null;
    }
}

/**
 * 去除标题中的作者前缀（大小写无关，兼容多种作者名形态）
 * @param {string} title - 原始标题
 * @param {string} [author=''] - 作者名
 * @returns {string}
 */
function stripAuthorPrefix(title, author = '') {
    const str = String(title ?? '');
    if (!author) return str.trim();
    const lower = str.toLowerCase();
    const variants = new Set([
        author,
        author.replace(/_/g, ' '),
        author.replace(/\s+/g, '_'),
        author.replace(/\(.*?\)/g, '')
    ]);
    for (const variant of variants) {
        const normalized = String(variant ?? '').trim();
        if (!normalized) continue;
        const token = `[${normalized.toLowerCase()}]`;
        if (lower.startsWith(token)) return str.slice(token.length).trim();
    }
    return str.trim();
}

/**
 * 解析正整数配置项（非法值回退默认值）
 * @param {any} value - 原始配置值
 * @param {number} fallback - 默认值
 * @returns {number}
 */
function resolvePositiveInt(value, fallback) {
    const num = Number(value);
    return Number.isInteger(num) && num > 0 ? num : fallback;
}

/**
 * 全面处理 baseURL、动态 path 和 query 的拼接
 * @param {string} baseURL - 基础域名，例如 'https://example.com' 或 'https://example.com/api/'
 * @param {string} dynamicPath - 动态读取的路径，例如 '/users' 或 'users?tab=1'
 * @param {Object|string} [queryConfig] - 动态读取的查询参数（支持对象或字符串）
 * @returns {string} 完整的安全 URL
 */
function buildFullUrl(baseURL, dynamicPath = '', queryConfig = null) {
    try {
        // 1. 利用 new URL 的特性，自动合并 baseURL 和 dynamicPath
        // 即使 dynamicPath 包含或不包含斜杠，或者自带了 query，它都能正确处理
        const url = new URL(dynamicPath, baseURL);

        // 2. 处理额外的动态 Query 参数
        if (queryConfig) {
            if (typeof queryConfig === 'string') {
                // 如果配成的是字符串形式（如 "foo=bar&baz=1" 或 "?foo=bar"）
                const cleanQuery = queryConfig.startsWith('?') ? queryConfig.slice(1) : queryConfig;
                const additionalParams = new URLSearchParams(cleanQuery);
                for (const [key, value] of additionalParams) {
                    url.searchParams.append(key, value);
                }
            } else if (typeof queryConfig === 'object' && queryConfig !== null) {
                // 如果配成的是对象形式
                for (const [key, value] of Object.entries(queryConfig)) {
                    // 过滤掉 undefined 或 null 的无效配置
                    if (value !== undefined && value !== null) {
                        url.searchParams.append(key, value);
                    }
                }
            }
        }

        return url.toString();
    } catch {
        return null;
    }
}