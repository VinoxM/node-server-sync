import { ChatAgentClient } from '../client/chatAgentClient.js';
import { PromptTemplate } from '../prompt/promptTemplate.js';
import {
    QWEN_SERVICE_BASE_URL,
    QWEN_DEFAULT_CONFIG,
    AGENT_PROMPT_FOLDER
} from '../constants/agentConst.js';

/**
 * Qwen 语言类型识别 Prompt 模板
 */
export const qwenLangDetectPrompt = new PromptTemplate({
    label: 'qwen_lang_detect.md',
    folder: AGENT_PROMPT_FOLDER
});

/**
 * Qwen 通用多语言翻译 Prompt 模板
 */
export const qwenTranslatePrompt = new PromptTemplate({
    label: 'qwen_translate.md',
    folder: AGENT_PROMPT_FOLDER
});

/**
 * Qwen RSS 标题集数提取 Prompt 模板（支持单集 / 小数集 / 合集区间）
 */
export const qwenEpisodeResultPrompt = new PromptTemplate({
    label: 'qwen_episode_result.md',
    folder: AGENT_PROMPT_FOLDER
});

/**
 * Qwen 单视频文件名集数提取 Prompt 模板（严格单集 + 非正片特典识别）
 */
export const qwenEpisodeFilePrompt = new PromptTemplate({
    label: 'qwen_episode_file.md',
    folder: AGENT_PROMPT_FOLDER
});

/** 短 JSON 集数提取专用推理参数（关闭 repeat/frequency 惩罚避免破坏数字与 JSON 语法） */
const EPISODE_EXTRACT_BASE_PARAMS = Object.freeze({
    temperature: 0,
    max_tokens: 64,
    repeat_penalty: 1.0,
    frequency_penalty: 0
});

/** llama.cpp GBNF JSON Schema：RSS 标题集数提取 */
const RESULT_EPISODE_RESPONSE_FORMAT = Object.freeze({
    type: 'json_schema',
    json_schema: {
        name: 'rss_result_episode',
        strict: true,
        schema: {
            type: 'object',
            properties: {
                episode: { type: 'string' },
                type: { type: 'string', enum: ['single', 'batch', 'special', 'unknown'] }
            },
            required: ['episode', 'type'],
            additionalProperties: false
        }
    }
});

/** llama.cpp GBNF JSON Schema：单视频文件名集数提取 */
const FILE_EPISODE_RESPONSE_FORMAT = Object.freeze({
    type: 'json_schema',
    json_schema: {
        name: 'rss_file_episode',
        strict: true,
        schema: {
            type: 'object',
            properties: {
                episode: { type: 'string' },
                category: { type: 'string', enum: ['episode', 'extra', 'unknown'] }
            },
            required: ['episode', 'category'],
            additionalProperties: false
        }
    }
});

const SINGLE_EPISODE_RE = /^\d{1,4}(\.5)?$/;
const RANGE_EPISODE_RE = /^(\d{1,4}(?:\.5)?)\s*[-~～]\s*(\d{1,4}(?:\.5)?)$/;

/**
 * 动态获取 Qwen 服务 Base URL (兼容 down-stream.qwen.baseURL 与 down-stream.qwen.url)
 * @returns {string} Base URL
 */
export function getQwenBaseURL() {
    let url = __env.get('down-stream.qwen.baseURL');
    if (!url) {
        const fullUrl = __env.get('down-stream.qwen.url', QWEN_SERVICE_BASE_URL);
        url = String(fullUrl).replace(/\/v1\/chat\/completions\/?$/, '');
    }
    return url || QWEN_SERVICE_BASE_URL;
}

/**
 * 创建 Qwen 通用对话与语言处理 Agent 实例
 */
export const qwenAgent = new ChatAgentClient({
    baseURL: getQwenBaseURL,
    model: QWEN_DEFAULT_CONFIG.model,
    defaultParams: {
        temperature: QWEN_DEFAULT_CONFIG.temperature,
        max_tokens: QWEN_DEFAULT_CONFIG.max_tokens,
        repeat_penalty: QWEN_DEFAULT_CONFIG.repeat_penalty,
        frequency_penalty: QWEN_DEFAULT_CONFIG.frequency_penalty
    },
    defaultTimeout: QWEN_DEFAULT_CONFIG.timeout,
    name: 'QwenAgent'
});

/**
 * 根据订阅已有集数样本推断前导补零宽度（默认 2 位以对齐主流字幕组 01~12 风格）
 * @param {Array<string|number>} [existingEpisodes=[]]
 * @returns {number} 补零宽度 (0 表示不补零，2 表示至少 2 位，3 表示至少 3 位)
 */
export function detectEpisodePadWidth(existingEpisodes = []) {
    const samples = Array.from(existingEpisodes || [])
        .map(e => String(e ?? '').trim())
        .filter(e => /^\d{1,4}$/.test(e));
    if (samples.length === 0) return 2;

    const padded = samples.filter(e => e.length >= 2 && e.startsWith('0'));
    if (padded.length > 0) {
        return Math.min(3, Math.max(...padded.map(e => e.length)));
    }
    const singleDigitUnpadded = samples.filter(e => e.length === 1);
    if (singleDigitUnpadded.length > 0) {
        return 0;
    }
    return 2;
}

/**
 * 格式化单个集数字符串并按指定宽度对齐前导零（保留 .5 小数部分）
 * @param {string} rawNum - 合法数字串（如 "5", "05", "18.5"）
 * @param {number} [padWidth=2]
 * @returns {string}
 */
function formatSingleEpisodeNumber(rawNum, padWidth = 2) {
    const str = String(rawNum).trim();
    const [intPartRaw, decPart] = str.split('.');
    const intNum = parseInt(intPartRaw, 10);
    if (Number.isNaN(intNum) || intNum < 0) return '';
    const intStr = padWidth > 0 ? String(intNum).padStart(padWidth, '0') : String(intNum);
    return decPart !== undefined ? `${intStr}.${decPart}` : intStr;
}

/**
 * 白名单校验并归一化 RSS 标题提取结果（支持单集与区间合集）
 * @param {string} rawEpisode - 模型输出的 episode
 * @param {{ allowRange?: boolean, padWidth?: number }} [options={}]
 * @returns {{ valid: boolean, episode: string, isRange: boolean }}
 */
export function normalizeResultEpisode(rawEpisode, options = {}) {
    const { allowRange = true, padWidth = 2 } = options;
    const trimmed = String(rawEpisode ?? '').trim();
    if (!trimmed || trimmed === '-') {
        return { valid: false, episode: '-', isRange: false };
    }
    if (SINGLE_EPISODE_RE.test(trimmed)) {
        const formatted = formatSingleEpisodeNumber(trimmed, padWidth);
        return formatted ? { valid: true, episode: formatted, isRange: false } : { valid: false, episode: '-', isRange: false };
    }
    if (allowRange) {
        const rangeMatch = trimmed.match(RANGE_EPISODE_RE);
        if (rangeMatch) {
            const startNum = Number(rangeMatch[1]);
            const endNum = Number(rangeMatch[2]);
            if (Number.isFinite(startNum) && Number.isFinite(endNum) && startNum <= endNum && endNum <= 2000) {
                const startStr = formatSingleEpisodeNumber(rangeMatch[1], padWidth);
                const endStr = formatSingleEpisodeNumber(rangeMatch[2], padWidth);
                const combined = `${startStr}-${endStr}`;
                if (combined.length <= 10) {
                    return { valid: true, episode: combined, isRange: true };
                }
            }
        }
    }
    return { valid: false, episode: '-', isRange: false };
}

/**
 * 白名单校验并归一化单视频文件集数（严格仅接受单集数字/小数集，禁止区间和路径符号）
 * @param {string} rawEpisode - 模型输出的 episode
 * @param {{ padWidth?: number }} [options={}]
 * @returns {string|null}
 */
export function normalizeSingleFileEpisode(rawEpisode, options = {}) {
    const { padWidth = 2 } = options;
    const trimmed = String(rawEpisode ?? '').trim();
    if (!trimmed || trimmed === '-' || !SINGLE_EPISODE_RE.test(trimmed)) {
        return null;
    }
    const formatted = formatSingleEpisodeNumber(trimmed, padWidth);
    return formatted && formatted.length <= 10 ? formatted : null;
}

/**
 * 解析模型返回的 JSON 对象（带基础容错）
 * @param {string} rawResponse
 * @returns {Record<string, any>|null}
 */
function safeParseJsonObject(rawResponse) {
    if (!rawResponse || typeof rawResponse !== 'string') return null;
    try {
        return JSON.parse(rawResponse);
    } catch {
        const jsonMatch = rawResponse.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
            try {
                return JSON.parse(jsonMatch[0]);
            } catch {
                return null;
            }
        }
        return null;
    }
}

/**
 * 使用本地 Qwen2.5-3B 从 RSS 条目标题提取集数（支持单集、小数集、合集区间，带严格白名单校验）
 * @param {string} title - RSS 条目标题
 * @param {object} [options={}] - 调用选项
 * @param {boolean} [options.allowRange=true] - 是否允许区间合集 (如 01-12)
 * @param {number} [options.padWidth=2] - 前导补零宽度
 * @param {number} [options.timeout=30000] - 单次推理超时 (ms)
 * @param {AbortSignal} [options.signal] - 外部取消信号
 * @returns {Promise<{ valid: boolean, episode: string, type: string, raw: string }>}
 */
export async function extractRssResultEpisodeWithQwen(title, options = {}) {
    const { allowRange = true, padWidth = 2, timeout = 30000, signal } = options;
    if (!title || !String(title).trim()) {
        return { valid: false, episode: '-', type: 'unknown', raw: '' };
    }

    const rawResponse = await qwenAgent.chat(
        [
            qwenEpisodeResultPrompt.toMessage('system'),
            { role: 'user', content: String(title).trim() }
        ],
        {
            timeout,
            signal,
            params: {
                ...EPISODE_EXTRACT_BASE_PARAMS,
                response_format: RESULT_EPISODE_RESPONSE_FORMAT
            }
        }
    );

    const parsed = safeParseJsonObject(rawResponse);
    if (!parsed) {
        __log.warn('[QwenAgent] Parse RSS result episode JSON failed, raw:', rawResponse);
        return { valid: false, episode: '-', type: 'unknown', raw: rawResponse };
    }

    const type = typeof parsed.type === 'string' ? parsed.type : 'unknown';
    if (type === 'unknown') {
        return { valid: false, episode: '-', type: 'unknown', raw: rawResponse };
    }

    const normalized = normalizeResultEpisode(parsed.episode, { allowRange, padWidth });
    return {
        valid: normalized.valid,
        episode: normalized.episode,
        type: normalized.valid ? type : 'unknown',
        raw: rawResponse
    };
}

/**
 * 使用本地 Qwen2.5-3B 从单个下载视频文件名提取单集集数并识别非正片特典 (NCOP/PV/CM)
 * @param {object} context - 文件上下文
 * @param {string} [context.animeName] - 番剧名称
 * @param {string} context.fileName - 相对路径或文件名
 * @param {string} [context.simpleFileName] - 文件基名
 * @param {Array<string|number>} [context.existingEpisodes=[]] - 该订阅已有集数参考（用于双集号消歧与补零对齐）
 * @param {object} [options={}] - 调用选项
 * @param {number} [options.timeout=30000] - 单次推理超时 (ms)
 * @param {AbortSignal} [options.signal] - 外部取消信号
 * @returns {Promise<{ episode: string|null, category: 'episode'|'extra'|'unknown', raw: string }>}
 */
export async function extractEpisodeFileWithQwen(context, options = {}) {
    const { timeout = 30000, signal } = options;
    const fileLabel = String(context?.simpleFileName || context?.fileName || '').trim();
    if (!fileLabel) {
        return { episode: null, category: 'unknown', raw: '' };
    }

    const existingEpisodes = Array.isArray(context?.existingEpisodes) ? context.existingEpisodes : [];
    const padWidth = detectEpisodePadWidth(existingEpisodes);

    const parts = [];
    if (context?.animeName) {
        parts.push(`番剧名：${String(context.animeName).trim()}`);
    }
    parts.push(`文件名：${fileLabel}`);
    if (existingEpisodes.length > 0) {
        parts.push(`已有集数参考：${existingEpisodes.slice(0, 10).join(', ')}`);
    }

    const rawResponse = await qwenAgent.chat(
        [
            qwenEpisodeFilePrompt.toMessage('system'),
            { role: 'user', content: parts.join(' | ') }
        ],
        {
            timeout,
            signal,
            params: {
                ...EPISODE_EXTRACT_BASE_PARAMS,
                response_format: FILE_EPISODE_RESPONSE_FORMAT
            }
        }
    );

    const parsed = safeParseJsonObject(rawResponse);
    if (!parsed) {
        __log.warn('[QwenAgent] Parse episode file JSON failed, raw:', rawResponse);
        return { episode: null, category: 'unknown', raw: rawResponse };
    }

    const category = ['episode', 'extra', 'unknown'].includes(parsed.category) ? parsed.category : 'unknown';
    if (category === 'extra') {
        return { episode: null, category: 'extra', raw: rawResponse };
    }
    if (category === 'episode') {
        const episode = normalizeSingleFileEpisode(parsed.episode, { padWidth });
        if (episode) {
            return { episode, category: 'episode', raw: rawResponse };
        }
    }
    return { episode: null, category: 'unknown', raw: rawResponse };
}

/**
 * 判定输入文本的语言类型（返回结构化对象）
 * @param {string} text - 待检测的文本
 * @param {object} [options={}] - 请求选项
 * @returns {Promise<{ language: string, reason: string }>} 结构化的识别结果
 */
export async function detectLanguage(text, options = {}) {
    if (!text || !text.trim()) {
        return { language: '未知', reason: '输入文本为空' };
    }

    const rawResponse = await qwenAgent.chat(
        [
            qwenLangDetectPrompt.toMessage('system'),
            { role: 'user', content: text }
        ],
        options
    );

    // 结构化 JSON 提取与解析容错
    const parsed = safeParseJsonObject(rawResponse);
    if (parsed) {
        return {
            language: parsed.language || '未知',
            reason: parsed.reason || ''
        };
    }

    __log.warn('[QwenAgent] Parse language detection JSON failed, raw:', rawResponse);
    return {
        language: rawResponse.trim(),
        reason: '非标准格式输出'
    };
}

/**
 * 尝试判定语言类型，出现异常时安全捕获并返回 null
 * @param {string} text - 待检测的文本
 * @param {object} [options={}] - 请求选项
 * @returns {Promise<{ language: string, reason: string }|null>}
 */
export async function tryDetectLanguage(text, options = {}) {
    try {
        return await detectLanguage(text, options);
    } catch (ex) {
        __log.error('[QwenAgent] detectLanguage failed, cause:', ex?.message || ex);
        return null;
    }
}

/**
 * 使用 Qwen 进行通用多语言翻译 (非流式)
 * @param {string} text - 原文
 * @param {object} [options={}] - 配置项
 * @param {string} [options.sourceLang='英文'] - 原语言
 * @param {string} [options.targetLang='中文'] - 目标语言
 * @returns {Promise<string>} 翻译结果
 */
export async function translateWithQwen(text, options = {}) {
    const { sourceLang = '英文', targetLang = '中文', ...restOptions } = options;
    const systemMessage = qwenTranslatePrompt.toMessage('system', { sourceLang, targetLang });

    return await qwenAgent.chat(
        [
            systemMessage,
            { role: 'user', content: text }
        ],
        restOptions
    );
}

/**
 * 使用 Qwen 进行流式通用翻译 (返回 AsyncGenerator)
 * @param {string} text - 原文
 * @param {object} [options={}] - 配置项
 * @param {string} [options.sourceLang='英文'] - 原语言
 * @param {string} [options.targetLang='中文'] - 目标语言
 * @returns {AsyncGenerator<string, void, unknown>}
 */
export async function* streamTranslateWithQwen(text, options = {}) {
    const { sourceLang = '英文', targetLang = '中文', ...restOptions } = options;
    const systemMessage = qwenTranslatePrompt.toMessage('system', { sourceLang, targetLang });

    yield* qwenAgent.streamChat(
        [
            systemMessage,
            { role: 'user', content: text }
        ],
        restOptions
    );
}

/**
 * 将 Qwen 翻译结果实时以打字机形式输出到控制台
 * @param {string} text - 原文
 * @param {object} [options={}] - 配置项
 * @param {function(string): void} [onChunk] - 每个 chunk 的回调
 * @returns {Promise<string>} 完整翻译文本
 */
export async function printStreamTranslateWithQwen(text, options = {}, onChunk = null) {
    let fullOutput = '';
    const stream = streamTranslateWithQwen(text, options);
    for await (const chunk of stream) {
        if (onChunk && typeof onChunk === 'function') {
            onChunk(chunk);
        } else {
            process.stdout.write(chunk);
        }
        fullOutput += chunk;
    }
    return fullOutput;
}
