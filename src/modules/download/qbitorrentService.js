import axios from 'axios';
import FormData from 'form-data';
import { join } from 'path';
import * as qbitStateConsts from './constants/qbitStateConst.js';
import { GetterContextSubscribe } from "#core/context/subscribe.js";

/**
 * @typedef {import('#types/downloadTypes.d.ts').QBitTorrentInfo} QBitTorrentInfo
 * @typedef {import('#types/downloadTypes.d.ts').QBitTorrentFile} QBitTorrentFile
 * @typedef {import('#types/downloadTypes.d.ts').QBitTorrentGroupState} QBitTorrentGroupState
 */

/** 默认业务隔离 Tag（固定单标签，不再为每个任务动态创建 UUID Tag） */
export const DEFAULT_QBIT_TAG = 'node-server';

/** 默认 qBittorrent WebUI 请求超时时间 (ms) */
const DEFAULT_QBIT_TIMEOUT_MS = 10000;

/** RFC 4648 Base32 字符表（用于将 32 位 Base32 Magnet Hash 转为 40 位 Hex） */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** @type {GetterContextSubscribe<{ url: string, savePath: string, timeout: number }>} 动态订阅 qBittorrent 配置 */
const qbitOption = new GetterContextSubscribe("QBit Option", () => {
    const qbitRpc = __env.get('qbit.rpc', {});
    const host = qbitRpc?.host ?? 'storage.vinoxm.lan';
    const port = qbitRpc?.port ?? '9801';
    const savePath = qbitRpc?.savePath ?? '/mnt/media/Downloads';
    const timeout = Number(qbitRpc?.timeout) > 0 ? Number(qbitRpc.timeout) : DEFAULT_QBIT_TIMEOUT_MS;
    return {
        url: `http://${host}:${port}`,
        savePath,
        timeout
    };
});

/** 获取当前 qBittorrent WebUI API 地址 */
const getQBitUrl = () => qbitOption?.getValue()?.url ?? 'http://storage.vinoxm.lan:9801';

/** 获取当前 qBittorrent 默认下载保存根路径 */
const getQBitDownloadPath = () => qbitOption?.getValue()?.savePath ?? '/mnt/media/Downloads';

/** 获取当前 qBittorrent API 请求超时毫秒数 */
const getQBitTimeout = () => qbitOption?.getValue()?.timeout ?? DEFAULT_QBIT_TIMEOUT_MS;

/** qBittorrent Web API 端点常量定义 */
const qbitApi = {
    addTorrent: '/api/v2/torrents/add',
    torrentInfo: '/api/v2/torrents/info',
    torrentFiles: '/api/v2/torrents/files',
    deleteTorrent: '/api/v2/torrents/delete',
    stopTorrent: '/api/v2/torrents/stop',
    startTorrent: '/api/v2/torrents/start'
};

/**
 * 将 32 位 Base32 编码的 BTIH 转换为 40 位小写十六进制 InfoHash
 * @param {string} base32Str
 * @returns {string|null}
 */
function base32ToHex(base32Str) {
    const normalized = base32Str.toUpperCase().replace(/=+$/, '');
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (let i = 0; i < normalized.length; i++) {
        const idx = BASE32_ALPHABET.indexOf(normalized[i]);
        if (idx === -1) return null;
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    if (bytes.length !== 20) return null;
    return bytes.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 从磁力链接或原始哈希字符串中提取标准化的 40 位小写 InfoHash
 * 支持 40 位 Hex BTIH、32 位 Base32 BTIH 及 64 位 v2 BTMH（截断前 40 位）
 * @param {string} torrent - Magnet URI 或原始 InfoHash
 * @returns {string|null} 标准化小写 InfoHash；无法提取（如 HTTP .torrent 链接）时返回 null
 */
export function extractInfoHash(torrent) {
    if (typeof torrent !== 'string') return null;
    const trimmed = torrent.trim();
    if (!trimmed) return null;

    // 裸 40 位 Hex InfoHash
    if (/^[0-9a-fA-F]{40}$/.test(trimmed)) {
        return trimmed.toLowerCase();
    }

    // Magnet URI: urn:btih:<40-hex | 32-base32>
    const btihMatch = trimmed.match(/xt=urn:btih:([0-9a-zA-Z]+)/i);
    if (btihMatch) {
        const raw = btihMatch[1];
        if (/^[0-9a-fA-F]{40}$/.test(raw)) {
            return raw.toLowerCase();
        }
        if (raw.length === 32) {
            return base32ToHex(raw);
        }
    }

    // Magnet URI v2: urn:btmh:1220<64-hex>（qBittorrent InfoHash 为前 40 位截断）
    const btmhMatch = trimmed.match(/xt=urn:btmh:1220([0-9a-fA-F]{64})/i);
    if (btmhMatch) {
        return btmhMatch[1].slice(0, 40).toLowerCase();
    }

    return null;
}

/**
 * 判断异常是否属于 qBittorrent HTTP 请求超时错误
 * @param {any} err
 * @returns {boolean}
 */
export function isQbitTimeoutError(err) {
    if (!err || typeof err !== 'object') return false;
    const code = typeof err.code === 'string' ? err.code.toUpperCase() : '';
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') return true;
    return typeof err.message === 'string' && /timeout/i.test(err.message);
}

/**
 * 格式化 qBittorrent 异常响应摘要（单行截断，避免冗余内容入库）
 * @param {any} response
 * @param {number} [maxLen=120]
 * @returns {string}
 */
function formatQbitResponseSummary(response, maxLen = 120) {
    if (response === undefined || response === null) return 'empty';
    let raw = '';
    if (typeof response === 'string') {
        raw = response;
    } else {
        try {
            raw = JSON.stringify(response);
        } catch {
            raw = String(response);
        }
    }
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) return 'empty';
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

/**
 * 向 qBittorrent 发送 POST 请求
 * - `/api/v2/torrents/add` 使用 multipart/form-data 并显式附带 Content-Length，避免 chunked 编码在代理/网关挂起
 * - 其余控制接口使用 application/x-www-form-urlencoded，轻量且自带准确长度
 * @param {string} urlPath - API 路径
 * @param {Record<string, any>} data - 请求表单参数
 * @param {{ multipart?: boolean }} [options]
 * @returns {Promise<any>}
 */
async function postQbitApi(urlPath, data, { multipart = false } = {}) {
    if (multipart) {
        const form = new FormData();
        Object.keys(data).forEach(k => form.append(k, data[k]));
        const headers = { ...form.getHeaders() };
        try {
            headers['Content-Length'] = form.getLengthSync();
        } catch {
            // 非同步可读流场景忽略，由传输层兜底
        }
        const addResponse = await axios.post(`${getQBitUrl()}${urlPath}`, form, {
            headers,
            timeout: getQBitTimeout(),
            proxy: false
        });
        return addResponse.data;
    }

    const params = new URLSearchParams();
    Object.keys(data).forEach(k => {
        if (data[k] !== undefined && data[k] !== null) {
            params.append(k, String(data[k]));
        }
    });
    const addResponse = await axios.post(`${getQBitUrl()}${urlPath}`, params.toString(), {
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: getQBitTimeout(),
        proxy: false
    });
    return addResponse.data;
}

/**
 * 向 qBittorrent 发送 GET 请求
 * @param {string} urlPath - API 路径
 * @param {Record<string, any>} [params] - 查询参数
 * @returns {Promise<any>}
 */
async function getQbitApi(urlPath, params) {
    const addResponse = await axios.get(`${getQBitUrl()}${urlPath}`, {
        params,
        timeout: getQBitTimeout(),
        proxy: false
    });
    return addResponse.data;
}

/**
 * 添加一个磁力链接或种子下载任务（固定 Category + 固定单 Tag + InfoHash 关联）
 * @param {string} torrent - 磁力链接 (Magnet URI) 或 HTTP 下载链接
 * @param {string} [savePath='Anime'] - 相对存储子目录
 * @param {string} [category='Anime'] - 分类名称
 * @param {string} [tag=DEFAULT_QBIT_TAG] - 业务隔离固定标签
 * @returns {Promise<{ hash: string|null, tag: string, category: string }>}
 */
export async function addTorrent(torrent, savePath = 'Anime', category = 'Anime', tag = DEFAULT_QBIT_TAG) {
    if (typeof torrent !== 'string' || !torrent.trim()) {
        __throwMessage('Invalid torrent.');
    }
    const qbitDownloadPath = getQBitDownloadPath();
    const hash = extractInfoHash(torrent);
    const addResponse = await postQbitApi(qbitApi.addTorrent, {
        urls: torrent,
        savepath: join(qbitDownloadPath, savePath),
        isPaused: 'false',
        tags: tag,
        category
    }, { multipart: true });
    if (addResponse === 'Ok.') {
        __log.info(`[QBit] Torrent task added. Hash: ${hash ?? 'unknown'}, Category: ${category}, Tag: ${tag}`);
        return { hash, tag, category };
    } else {
        const responseSummary = formatQbitResponseSummary(addResponse);
        __log.error(`[QBit] Add torrent task failed (response: ${responseSummary}).`, addResponse);
        __throwMessage(`add qbitorrent task failed (response: ${responseSummary}).`);
    }
}

/**
 * 根据 InfoHash 精确查询单个 Torrent 任务信息（过渡期兼容旧 uuid tag 查询）
 * @param {string} [hashOrLegacyUuid] - 种子 InfoHash（或过渡期旧版 UUID）
 * @param {string} [legacyHash] - 兼容旧签名 `(uuid, hash)` 的第二参数
 * @returns {Promise<QBitTorrentInfo|null>}
 */
export async function torrentInfo(hashOrLegacyUuid, legacyHash) {
    const targetHash = legacyHash || (typeof hashOrLegacyUuid === 'string' && /^[0-9a-fA-F]{40}$/.test(hashOrLegacyUuid.trim()) ? hashOrLegacyUuid.trim().toLowerCase() : null);
    let torrents = null;
    if (targetHash) {
        torrents = await getQbitApi(qbitApi.torrentInfo, { hashes: targetHash.toLowerCase() });
    } else if (hashOrLegacyUuid) {
        torrents = await getQbitApi(qbitApi.torrentInfo, { tag: `query:${hashOrLegacyUuid}` });
    }
    return torrents && Array.isArray(torrents) ? (torrents[0] ?? null) : null;
}

/**
 * 获取指定种子内部包含的所有文件列表与下载进度
 * @param {string} hash - 种子 Hash
 * @returns {Promise<QBitTorrentFile[]>} 文件列表
 */
export async function torrentFiles(hash) {
    if (!hash) return [];
    return await getQbitApi(qbitApi.torrentFiles, { hash: String(hash).toLowerCase() });
}

/**
 * 删除指定的 Torrent 任务
 * @param {string} hash - 种子 Hash
 * @param {boolean} [deleteFile=false] - 是否同时删除本地已下载的文件数据
 * @returns {Promise<any>}
 */
export async function deleteTorrent(hash, deleteFile = false) {
    if (!hash) return null;
    return await postQbitApi(qbitApi.deleteTorrent, { hashes: String(hash).toLowerCase(), deleteFiles: String(deleteFile) });
}

/**
 * 批量查询多个 InfoHash 对应的 Torrent 任务信息列表
 * @param {string[]|Set<string>} hashes - Hash 集合
 * @returns {Promise<QBitTorrentInfo[]>}
 */
export async function torrentsInfo(hashes) {
    const normalized = Array.from(new Set(
        Array.from(hashes || [])
            .filter(h => typeof h === 'string' && h.trim().length > 0)
            .map(h => h.trim().toLowerCase())
    ));
    if (normalized.length === 0) return [];
    const data = await getQbitApi(qbitApi.torrentInfo, { hashes: normalized.join("|") });
    return Array.isArray(data) ? data : [];
}

/**
 * 根据 Torrent 的细分状态码映射归类为大类状态枚举 (如 DOWNLOADING, SEEDING, COMPLETE 等)
 * @param {QBitTorrentInfo} info - 种子详情
 * @returns {QBitTorrentGroupState} 状态大类
 */
export function generateTorrentState(info) {
    const state = info?.state;
    return Object.keys(qbitStateConsts).find(s => {
        const stateConsts = qbitStateConsts[s];
        return Object.keys(stateConsts).includes(state);
    }) ?? 'UNKNOWN';
}

/**
 * 批量停止/暂停指定的 Torrent 任务
 * @param {string[]|Set<string>} hashes - Hash 集合
 * @returns {Promise<any>}
 */
export async function stopTorrent(hashes) {
    const normalized = Array.from(hashes || []).filter(Boolean).map(h => String(h).toLowerCase());
    if (normalized.length === 0) return null;
    return await postQbitApi(qbitApi.stopTorrent, { hashes: normalized.join("|") });
}

/**
 * 批量启动/恢复指定的 Torrent 任务
 * @param {string[]|Set<string>} hashes - Hash 集合
 * @returns {Promise<any>}
 */
export async function startTorrent(hashes) {
    const normalized = Array.from(hashes || []).filter(Boolean).map(h => String(h).toLowerCase());
    if (normalized.length === 0) return null;
    return await postQbitApi(qbitApi.startTorrent, { hashes: normalized.join("|") });
}
