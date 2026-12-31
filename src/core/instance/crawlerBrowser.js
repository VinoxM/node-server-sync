import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

/** 浏览器空闲回收超时默认值 (毫秒)：超过该时间未发起请求则自动关闭浏览器释放资源 */
const DEFAULT_IDLE_TIMEOUT = 5 * 60 * 1000;

/** 页面默认视口尺寸 */
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** 默认 User-Agent 标识 */
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

/** 浏览器启动的基础参数 (容器环境必需) */
const BASE_LAUNCH_ARGS = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];

/** 页面导航/等待选择器的默认超时时间 (毫秒) */
const DEFAULT_TIMEOUT = 30 * 1000;

/** 默认拦截阻断的资源类型（仅图片/字体/媒体，脚本与文档不拦截） */
const DEFAULT_BLOCK_RESOURCES = ['image', 'font', 'media'];

/** 禁止被拦截阻断的资源类型（阻断后会导致 Cloudflare 挑战/页面脚本无法执行） */
const NEVER_BLOCK_RESOURCES = ['document', 'script', 'xhr', 'fetch', 'websocket', 'eventsource', 'manifest'];

/**
 * 爬虫浏览器单例管理器
 * 内部持有一个长驻的 Puppeteer Browser 实例，采用「惰性启动 + 空闲超时自动回收」策略：
 * 每次打开页面都会重置空闲计时器，长时间无请求时自动关闭浏览器，释放内存与进程句柄。
 * 配置读取自 `browser` 节点 (代理缺省回退到 `axios.proxy`)：
 * ```
 * crawl:
 *   browser:
 *     headless: true                 # 是否无头模式 (默认 true，等价新版无头)
 *     executablePath: /usr/bin/chromium # 可选，浏览器可执行文件路径（缺省自动读取 PUPPETEER_EXECUTABLE_PATH 或按环境探测）
 *     idleTimeout: 300000            # 空闲回收毫秒数，<= 0 表示不自动回收
 *     proxy: http://host:port        # 代理地址，支持字符串或 { protocol, host, port }，传 false 关闭
 *     args: []                      # 追加的浏览器启动参数
 *     blockResources: ['image', 'font', 'media']  # 拦截阻断的资源类型，传 [] 或 false 关闭
 * ```
 */
class CrawlerBrowser {
    /** @type {CrawlerBrowser} 单例实例 */
    static instance = new CrawlerBrowser();

    /** @type {import('puppeteer-core').Browser|null} 当前持有的浏览器实例 */
    #browser = null;

    /** @type {Promise<import('puppeteer-core').Browser>|null} 启动中的浏览器 Promise (避免并发重复启动) */
    #launching = null;

    /** @type {NodeJS.Timeout|null} 空闲回收定时器 */
    #idleTimer = null;

    /** @type {number} 空闲回收超时时间 (毫秒)，<= 0 表示不自动回收 */
    #idleTimeout;

    constructor() {
    }

    #getIdleTimeout() {        
        this.#idleTimeout ??= this.#getConfig().idleTimeout ?? DEFAULT_IDLE_TIMEOUT;
        return this.#idleTimeout;
    }

    /**
     * 读取浏览器配置项
     * @returns {object}
     */
    #getConfig() {
        return __env?.get?.('crawl.browser', {}) ?? {};
    }

    /**
     * 解析代理服务器地址，支持字符串或 { protocol, host, port } 对象
     * @param {object} config - 浏览器配置项
     * @returns {string|null}
     */
    #resolveProxyUrl(config) {
        const proxy = config.proxy === undefined ? __env?.get?.('axios.proxy') : config.proxy;
        if (!proxy) return null;
        if (typeof proxy === 'string') return proxy;
        const { protocol = 'http', host, port } = proxy;
        return host ? `${protocol}://${host}${port ? `:${port}` : ''}` : null;
    }

    /**
     * 组装浏览器启动参数
     * @param {object} config - 浏览器配置项
     * @returns {string[]}
     */
    #resolveLaunchArgs(config) {
        const args = [...BASE_LAUNCH_ARGS, ...(config.args ?? [])];
        const proxyUrl = this.#resolveProxyUrl(config);
        if (proxyUrl) args.push(`--proxy-server=${proxyUrl}`);
        return args;
    }

    /**
     * 解析浏览器可执行文件路径
     * 优先级：crawl.browser.executablePath > 环境变量 PUPPETEER_EXECUTABLE_PATH >
     * 生产环境默认 /usr/bin/chromium > 开发环境自动探测本机或缓存的 Chrome/Chromium
     * @param {object} config - 浏览器配置项
     * @returns {string|null}
     */
    #resolveExecutablePath(config) {
        if (config.executablePath) return config.executablePath;
        if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
        if (!__env.isDev()) return '/usr/bin/chromium';

        const candidates = [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
        ];
        for (const candidate of candidates) {
            if (fs.existsSync(candidate)) return candidate;
        }

        // 兼容本地开发环境 ~/.cache/puppeteer 中已缓存的 Chrome 二进制
        const cacheRoot = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
        if (fs.existsSync(cacheRoot)) {
            try {
                const versions = fs.readdirSync(cacheRoot).sort().reverse();
                for (const ver of versions) {
                    const chromeBin = path.join(cacheRoot, ver, 'chrome-linux64', 'chrome');
                    if (fs.existsSync(chromeBin)) return chromeBin;
                }
            } catch { /* ignore */ }
        }
        return null;
    }

    /**
     * 启动一个新的 Puppeteer 浏览器实例 (惰性调用)
     * @returns {Promise<import('puppeteer-core').Browser>}
     */
    async #launch() {
        const config = this.#getConfig();
        const options = {
            headless: config.headless ?? true,
            args: this.#resolveLaunchArgs(config),
        };
        const executablePath = this.#resolveExecutablePath(config);
        if (executablePath) {
            options.executablePath = executablePath;
        } else {
            options.channel = 'chrome';
        }
        const browser = await puppeteer.launch(options);
        browser.on('disconnected', () => {
            if (this.#browser === browser) this.#browser = null;
            this.#clearIdleTimer();
        });
        __log.info('[CrawlerBrowser] Browser launched.');
        return browser;
    }

    /**
     * 获取可用浏览器实例，必要时惰性启动，并重置空闲回收计时
     * @returns {Promise<import('puppeteer-core').Browser>}
     */
    async #acquire() {
        this.#resetIdleTimer();
        if (this.#browser?.connected) return this.#browser;
        this.#launching ??= this.#launch();
        try {
            this.#browser = await this.#launching;
            return this.#browser;
        } finally {
            this.#launching = null;
        }
    }

    /**
     * 重置空闲回收定时器
     */
    #resetIdleTimer() {
        this.#clearIdleTimer();
        const idleTimeout = this.#getIdleTimeout();
        if (!(idleTimeout > 0)) return;
        this.#idleTimer = setTimeout(() => {
            __log.info('[CrawlerBrowser] Idle timeout reached, closing browser.');
            this.close();
        }, idleTimeout);
        this.#idleTimer.unref?.();
    }

    /**
     * 清除空闲回收定时器
     */
    #clearIdleTimer() {
        if (this.#idleTimer) {
            clearTimeout(this.#idleTimer);
            this.#idleTimer = null;
        }
    }

    /**
     * 解析需要拦截阻断的资源类型列表
     * 仅阻断图片/字体/媒体等无关资源，禁止阻断 script/document/xhr 等（否则 Cloudflare 挑战无法完成）
     * @param {object} config - 浏览器配置项
     * @returns {string[]}
     */
    #resolveBlockResources(config) {
        const blockResources = config.blockResources === undefined
            ? DEFAULT_BLOCK_RESOURCES
            : config.blockResources;
        if (!blockResources) return [];
        const list = Array.isArray(blockResources) ? blockResources : [blockResources];
        return list
            .map(type => String(type).trim().toLowerCase())
            .filter(type => type && !NEVER_BLOCK_RESOURCES.includes(type));
    }

    /**
     * 创建并初始化一个 Page（视口、UA、可选资源拦截）
     * @param {import('puppeteer-core').Browser} browser - 浏览器实例
     * @param {{ viewport?: { width: number, height: number }, userAgent?: string }} [options] - 页面级可选配置
     * @returns {Promise<import('puppeteer-core').Page>}
     */
    async #createPage(browser, options = {}) {
        const { viewport = DEFAULT_VIEWPORT, userAgent = DEFAULT_USER_AGENT } = options;
        const page = await this.#createRawPage(browser, viewport, userAgent);
        const blockResources = this.#resolveBlockResources(this.#getConfig());
        if (blockResources.length > 0) {
            await page.setRequestInterception(true);
            page.on('request', request => {
                if (blockResources.includes(request.resourceType())) {
                    request.abort('blockedbyclient').catch(() => { });
                } else {
                    request.continue().catch(() => { });
                }
            });
        }
        return page;
    }

    /**
     * 创建基础 Page 并设置视口与 UA
     * @param {import('puppeteer-core').Browser} browser - 浏览器实例
     * @param {{ width: number, height: number }} viewport - 视口尺寸
     * @param {string} userAgent - User-Agent
     * @returns {Promise<import('puppeteer-core').Page>}
     */
    async #createRawPage(browser, viewport, userAgent) {
        const page = await browser.newPage();
        await page.setViewport(viewport);
        await page.setUserAgent(userAgent);
        return page;
    }

    /**
     * 判断当前页面是否为 Cloudflare 挑战页
     * @param {import('puppeteer-core').Page} page - 页面实例
     * @returns {Promise<boolean>}
     */
    async #isChallengePage(page) {
        try {
            const html = await page.content();
            return /cf-challenge|cf-browser-verification|challenge-platform|just a moment|turnstile/i.test(html);
        } catch {
            return false;
        }
    }

    /**
     * 归类导航/等待/回调的失败原因，便于调用方区分「超时 / CF 挑战 / selector 失效 / 其他」
     * @param {import('puppeteer-core').Page|null} page - 页面实例
     * @param {any} error - 原始异常
     * @returns {Promise<{ type: 'cf-challenge'|'timeout'|'selector'|'unknown', message: string }>}
     */
    async #classifyError(page, error) {
        const message = error?.message ?? String(error);
        if (page && await this.#isChallengePage(page)) {
            return { type: 'cf-challenge', message };
        }
        if (/timeout/i.test(message) || error?.name === 'TimeoutError') {
            return { type: 'timeout', message };
        }
        if (/selector/i.test(message)) {
            return { type: 'selector', message };
        }
        return { type: 'unknown', message };
    }

    /**
     * 在指定 Page 上导航并执行页面内回调
     * @template T
     * @param {import('puppeteer-core').Page} page - 页面实例
     * @param {string} url - 目标页面地址
     * @param {((...args: any[]) => T)} [callback] - 页面上下文回调函数
     * @param {{ waitUntil?: string, waitSelector?: string, timeout?: number, callbackArgs?: any[], signal?: AbortSignal }} [options] - 导航与回调配置
     * @returns {Promise<{ ok: boolean, data?: Awaited<T>|null, error?: { type: string, message: string } }>}
     */
    async #navigateAndEvaluate(page, url, callback, options = {}) {
        const {
            waitUntil = 'networkidle2',
            waitSelector = 'body',
            timeout = DEFAULT_TIMEOUT,
            callbackArgs = [],
            signal = null
        } = options;
        try {
            await page.goto(url, { waitUntil, timeout });
            if (waitSelector) await page.waitForSelector(waitSelector, { timeout });
            const data = callback ? await page.evaluate(callback, ...callbackArgs) : null;
            return { ok: true, data: data ?? null };
        } catch (error) {
            const message = error?.message ?? String(error);
            if (signal?.aborted) {
                return { ok: false, error: { type: 'aborted', message } };
            }
            return { ok: false, error: await this.#classifyError(page, error) };
        }
    }

    /**
     * 打开目标 URL 并执行页面内回调，自动管理 Page 的创建与释放
     * @template T
     * @param {string} url - 目标页面地址
     * @param {((...args: any[]) => T)} [callback] - 在浏览器页面上下文中执行的函数 (page.evaluate)
     * @param {{ viewport?: { width: number, height: number }, userAgent?: string, waitUntil?: string, waitSelector?: string, timeout?: number, callbackArgs?: any[], signal?: AbortSignal, onError?: (error: { type: string, message: string }, url: string) => void }} [options] - 页面级可选配置
     * @returns {Promise<Awaited<T>|null>} 回调执行结果，失败或已中止时返回 null
     */
    async openURL(url, callback, options = {}) {
        const { signal } = options;
        if (signal?.aborted) return null;
        let page = null;
        // 中止时立即关闭 page，打断进行中的 goto / waitForSelector 等待
        const onAbort = () => { page?.close().catch(() => { }); };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const browser = await this.#acquire();
            if (signal?.aborted) return null;
            page = await this.#createPage(browser, options);
            if (signal?.aborted) return null;
            __log.debug(`[CrawlerBrowser] Open URL: ${url}`);
            const { ok, data, error } = await this.#navigateAndEvaluate(page, url, callback, options);
            if (!ok) {
                if (error.type === 'aborted') {
                    __log.info(`[CrawlerBrowser] Open URL[${url}] aborted.`);
                    return null;
                }
                __log.error(`[CrawlerBrowser] Open URL[${url}] and handle failed(${error.type}).`, error.message);
                options.onError?.(error, url);
                return null;
            }
            return data;
        } catch (error) {
            const message = error?.message ?? String(error);
            if (signal?.aborted) {
                __log.info(`[CrawlerBrowser] Open URL[${url}] aborted.`);
                return null;
            }
            __log.error(`[CrawlerBrowser] Open URL[${url}] and handle failed.`, message);
            options.onError?.({ type: 'unknown', message }, url);
            return null;
        } finally {
            signal?.removeEventListener('abort', onAbort);
            await page?.close().catch(() => { });
            this.#resetIdleTimer();
        }
    }

    /**
     * 在同一个 Page 上顺序访问多个 URL 并分别执行回调，复用 page 以减少创建/销毁与冷启动开销
     * @param {Array<{ url: string, callback?: (...args: any[]) => any, callbackArgs?: any[], waitUntil?: string, waitSelector?: string, timeout?: number }>} steps - 顺序执行的步骤列表
     * @param {{ viewport?: { width: number, height: number }, userAgent?: string, signal?: AbortSignal, onError?: (error: { type: string, message: string }, url: string) => void }} [options] - 页面级可选配置
     * @returns {Promise<Array<any>>} 与 steps 等长的回调结果数组，失败项为 null
     */
    async openURLsSequentially(steps, options = {}) {
        if (!Array.isArray(steps) || steps.length === 0) return [];
        const { signal } = options;
        if (signal?.aborted) return steps.map(() => null);
        const results = steps.map(() => null);
        let page = null;
        const onAbort = () => { page?.close().catch(() => { }); };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const browser = await this.#acquire();
            if (signal?.aborted) return results;
            page = await this.#createPage(browser, options);
            if (signal?.aborted) return results;
            for (let i = 0; i < steps.length; i++) {
                if (signal?.aborted) break;
                const { url, callback, callbackArgs, waitUntil, waitSelector, timeout } = steps[i] ?? {};
                if (!url) continue;
                __log.debug(`[CrawlerBrowser] Open URL: ${url}`);
                const { ok, data, error } = await this.#navigateAndEvaluate(page, url, callback, {
                    waitUntil: waitUntil ?? options.waitUntil,
                    waitSelector: waitSelector ?? options.waitSelector,
                    timeout: timeout ?? options.timeout,
                    callbackArgs,
                    signal
                });
                if (!ok) {
                    if (error.type === 'aborted') {
                        __log.info(`[CrawlerBrowser] Open URL[${url}] aborted.`);
                        break;
                    }
                    __log.error(`[CrawlerBrowser] Open URL[${url}] and handle failed(${error.type}).`, error.message);
                    options.onError?.(error, url);
                    continue;
                }
                results[i] = data;
            }
            return results;
        } catch (error) {
            const message = error?.message ?? String(error);
            if (signal?.aborted) {
                __log.info('[CrawlerBrowser] Open URLs sequentially aborted.');
                return results;
            }
            __log.error('[CrawlerBrowser] Open URLs sequentially failed.', message);
            options.onError?.({ type: 'unknown', message }, steps.map(step => step?.url).filter(Boolean).join(','));
            return results;
        } finally {
            signal?.removeEventListener('abort', onAbort);
            await page?.close().catch(() => { });
            this.#resetIdleTimer();
        }
    }

    /**
     * 获取底层浏览器实例 (未启动或已断开时返回 null)
     * @returns {import('puppeteer-core').Browser|null}
     */
    getBrowser() {
        return this.#browser?.connected ? this.#browser : null;
    }

    /**
     * 关闭浏览器并清理定时器
     * @returns {Promise<void>}
     */
    async close() {
        this.#clearIdleTimer();
        const browser = this.#browser;
        this.#browser = null;
        if (!browser) return;
        try {
            await browser.close();
            __log.info('[CrawlerBrowser] Browser closed.');
        } catch (error) {
            __log.warn('[CrawlerBrowser] Browser close failed.', error?.message ?? error);
        }
    }
}

/** 爬虫浏览器快捷单例操作入口 */
export const crawlerBrowser = {
    /**
     * 打开 URL 并在页面上下文中执行回调
     * @template T
     * @param {string} url - 目标页面地址
     * @param {((...args: any[]) => T)} [callback] - 页面上下文回调函数 (page.evaluate)
     * @param {{ viewport?: { width: number, height: number }, userAgent?: string, waitUntil?: string, waitSelector?: string, timeout?: number, callbackArgs?: any[], signal?: AbortSignal, onError?: (error: { type: string, message: string }, url: string) => void }} [options] - 页面级可选配置
     * @returns {Promise<Awaited<T>|null>}
     */
    openURL: (url, callback, options) => CrawlerBrowser.instance.openURL(url, callback, options),
    /**
     * 复用同一个 Page 顺序访问多个 URL 并分别执行回调
     * @param {Array<{ url: string, callback?: (...args: any[]) => any, callbackArgs?: any[], waitUntil?: string, waitSelector?: string, timeout?: number }>} steps - 顺序执行的步骤列表
     * @param {{ viewport?: { width: number, height: number }, userAgent?: string, signal?: AbortSignal, onError?: (error: { type: string, message: string }, url: string) => void }} [options] - 页面级可选配置
     * @returns {Promise<Array<any>>} 与 steps 等长的回调结果数组，失败项为 null
     */
    openURLsSequentially: (steps, options) => CrawlerBrowser.instance.openURLsSequentially(steps, options),
    /** 获取底层浏览器实例 */
    getBrowser: () => CrawlerBrowser.instance.getBrowser(),
    /** 关闭浏览器并释放资源 */
    close: () => CrawlerBrowser.instance.close(),
};

/**
 * 获取全局爬虫浏览器单例实例
 * @returns {CrawlerBrowser}
 */
export function getCrawlerBrowser() {
    return CrawlerBrowser.instance;
}
