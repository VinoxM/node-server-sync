import path from 'path';
import { getAnimeEpisode } from '#modules/anime/service/rss/rssEpisodeService.js';
import { getMinioClient } from "#core/instance/minioClient.js";
import { GetterContextSubscribe } from '#core/context/subscribe.js';
import rssSubtitleRep from '#modules/anime/repository/rss/rssSubtitleRep.js';
import { RSS_SUBTITLE_FILE_STATUS, RSS_SUBTITLE_STATUS } from '#modules/anime/constants/rssSubtitleStatusConst.js';
import { pushNotification } from '#api/sockets/notification.js';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import { sanitizeAlertSummary } from '#modules/notification/utils/notificationUtil.js';
import { copyRemoteFileToMinio, removeRemoteFiles } from '#modules/ssh/sshExecutorService.js';
import rssFontsRep from '#modules/anime/repository/rss/rssFontsRep.js';

const rssSubtitleMatchers = new GetterContextSubscribe('RssSubtitleMatchers', () => __env.get('rss.subtitleMatchers', []));

/**
 * 获取字幕标题正则匹配规则列表
 * @returns {string[]}
 */
export function getRssSubtitleMatchers() {
    return rssSubtitleMatchers.getValue() || [];
}

/**
 * 校验文件扩展名是否为字幕格式
 * @param {string} ext - 扩展名 (如 `.ass`, `.srt`, `.vtt`)
 * @returns {boolean}
 */
function isFileExtSubtitle(ext) {
    const reg = __env.get('rss.subtitleExtRegex');
    if (__isBlank(reg)) {
        __log.warn(`[RssEpisode] Get rss subtitle ext regex empty. Skipped validate file ext.`);
        return false;
    }
    try {
        return new RegExp(reg, 'i').test(ext);
    } catch (error) {
        __log.error(`[RssEpisode] Validate subtitle ext failed. Regex: ${reg}`, error);
        return false;
    }
}

/**
 * 生成字幕在 MinIO 上的存储对象路径
 * @param {string} season - 季度
 * @param {string} animeName - 动画名称
 * @param {string|number} episode - 集数/话数
 * @param {string} fileName - 字幕文件名
 * @returns {string}
 */
function generateSubtitleMinioLink(season, animeName, episode, fileName) {
    return `/anime/${season}/${animeName}/${episode}/${fileName}`;
}

/**
 * 根据文件名匹配提取字幕标题/语言标识
 * @param {string} fileName - 文件名
 * @returns {string} 提取到的标题或原文件名
 */
function generateSubtitleTitle(fileName) {
    let title = null;
    getRssSubtitleMatchers().some(match => {
        const exec = new RegExp(match, 'i').exec(fileName);
        if (exec !== null) {
            title = exec[1];
            return true;
        }
        return false;
    });
    return title ?? fileName;
}

/**
 * 解析并处理单条字幕文件（入库、转存 MinIO、转换 SRT 为 VTT、扫描 ASS 字体）
 * @param {number} taskId - 关联任务 ID
 * @param {number} subsId - 关联订阅 ID
 * @param {string} fileName - 字幕相对文件名
 * @param {string} rootPath - 本地根目录
 * @param {string} season - 所属季度
 * @param {string} animeName - 动画名称
 * @param {string} simpleFileName - 文件基名
 * @param {string|number|null} [useEpisode=null] - 显式指定的集数
 * @returns {Promise<{ complete: boolean, fileRemoved: boolean, missingFonts: string[], subtitleId: number|null }>}
 */
export async function resolveEpisodeSubtitle(taskId, subsId, fileName, rootPath, season, animeName, simpleFileName, useEpisode = null) {
    const result = {
        complete: false,
        fileRemoved: false,
        missingFonts: [],
        subtitleId: null
    };
    const ext = path.extname(fileName);
    if (!isFileExtSubtitle(ext)) return result;
    const simpleBaseName = path.basename(simpleFileName, ext);
    const filePath = path.join(rootPath, fileName);
    const fileExists = await rssSubtitleRep.selectExistsByFileNameAndRootPath(fileName, rootPath);
    if (fileExists) {
        __log.warn(`[RSS Subtitle] Skip resolve episode subtitle, cause resolved. File path: ${filePath}`);
        return result;
    }
    const episodeSubtitle = {
        taskId,
        subsId,
        fileName,
        rootPath
    };
    const episode = useEpisode ?? getAnimeEpisode(simpleFileName);
    if (episode !== null) {
        episodeSubtitle.episode = episode;
        episodeSubtitle.minioLink = generateSubtitleMinioLink(season, animeName, episode, simpleFileName);
    }
    // generate episode subtitle's title
    episodeSubtitle.title = generateSubtitleTitle(simpleBaseName);
    // insert episode subtitle
    const { lastId: subtitleId } = await rssSubtitleRep.insertOne(episodeSubtitle);
    result.subtitleId = subtitleId;

    if (!episodeSubtitle.minioLink) return result;
    // copy episode subtitle to minio
    const complete = await uploadSubtitleToMinio(filePath, episodeSubtitle.minioLink, subtitleId);
    if (!complete) {
        __log.warn(`[RSS Subtitle] Upload subtitle[${subtitleId}] to minio failed.`);
        return result;
    }
    const deleted = await removeRemoteFiles([filePath]);
    if (deleted === 0) {
        await rssSubtitleRep.updateSubtitleFileStatusById(subtitleId, RSS_SUBTITLE_FILE_STATUS.REMOVED);
        result.fileRemoved = true;
    }
    if (ext === '.srt') {
        const newMinioLink = await convertMinioSrtToVtt(episodeSubtitle.minioLink);
        newMinioLink && await rssSubtitleRep.updateSubtitleMinioLinkById(subtitleId, newMinioLink);
    } else if (ext === '.ass') {
        const fonts = await getMinioAssFonts(episodeSubtitle.minioLink);
        if (fonts) {
            await rssSubtitleRep.updateSubtitleFontsById(subtitleId, fonts.join(','));
            const existsFonts = await rssFontsRep.selectByTitles(fonts);
            result.missingFonts = fonts.filter(f => !existsFonts.some(({ title }) => title === f));
        }
    }
    return result;
}

const CAN_RETRY_EPISODE_SUBTITLE_STATUS = [
    RSS_SUBTITLE_STATUS.FAILED,
    RSS_SUBTITLE_STATUS.PREPARED
];

/**
 * 重试上传失败的字幕文件
 * @param {number} id - 字幕 ID
 * @returns {Promise<void>}
 */
export async function retryUploadEpisodeSubtitle(id) {
    // get episode subtitle from repository
    const subtitle = await rssSubtitleRep.selectOneById(id);
    subtitle || __throwMessage('Rss episode subtitle not exists.');
    const { rootPath, fileName, minioLink, status, fileStatus } = subtitle;
    CAN_RETRY_EPISODE_SUBTITLE_STATUS.includes(status) || __throwMessage('Cannot retry subtitle upload.');
    fileStatus === RSS_SUBTITLE_FILE_STATUS.REMOVED && __throwMessage('Subtitle file removed.');
    const filePath = path.join(rootPath, fileName);
    __isBlank(minioLink) && __throwMessage('Minio link is blank.');
    const complete = await uploadSubtitleToMinio(filePath, minioLink, id);

    complete || __throwMessage('Upload to minio failed.');
    const deleted = await removeRemoteFiles([filePath]);
    deleted !== 0 || await rssSubtitleRep.updateSubtitleFileStatusById(id, RSS_SUBTITLE_FILE_STATUS.REMOVED);
    const ext = path.extname(fileName);
    if (ext === '.srt') {
        const newMinioLink = await convertMinioSrtToVtt(minioLink);
        newMinioLink && await rssSubtitleRep.updateSubtitleMinioLinkById(id, newMinioLink);
    } else if (ext === '.ass') {
        const fonts = await getMinioAssFonts(minioLink);
        fonts && await rssSubtitleRep.updateSubtitleFontsById(id, fonts.join(','));
    }
}

/**
 * 更新字幕信息
 * @param {Object} body - 字幕参数
 * @returns {Promise<void>}
 */
export async function updateEpisodeSubtitle(body) {
    const { id, episode, title, fonts, rootPath, fileName, minioLink } = body;
    // get episode subtitle from repository
    const subtitle = await rssSubtitleRep.selectOneById(id);
    subtitle || __throwMessage('Rss episode subtitle not exists.');
    const data = {
        id, episode, title, rootPath, fileName, minioLink, fonts: null
    };
    if (__isNotEmptyArray(fonts)) {
        data.fonts = fonts.join(',');
    } else if (__isNotBlank(fonts)) {
        data.fonts = fonts;
    }
    await rssSubtitleRep.updateSubtitleById(data);
}

/**
 * 批量级联删除字幕记录（删除 MinIO 对象与本地临时文件）
 * @param {number} subtitleId - 字幕 ID
 * @returns {Promise<void>}
 */
export async function deleteEpisodeSubtitleBatch(subtitleIds) {
    if (__isEmptyArray(subtitleIds)) return { rows: 0 };
    let rows = 0;
    for (const subtitleId of subtitleIds) {
        try {
            await deleteEpisodeSubtitle(subtitleId);
            rows++;
        } catch (ignored) {
        }
    }
    return { rows };
}

/**
 * 级联删除字幕记录（删除 MinIO 对象与本地临时文件）
 * @param {Array<number>} subtitleId - 字幕 ID
 * @returns {Promise<void>}
 */
export async function deleteEpisodeSubtitle(subtitleId) {
    // get episode subtitle from repository
    const subtitle = await rssSubtitleRep.selectOneById(subtitleId);
    subtitle || __throwMessage('Rss episode subtitle not exists.');
    // update episode subtitle status to removed
    await rssSubtitleRep.updateSubtitleStatusById(subtitleId, RSS_SUBTITLE_STATUS.REMOVED);
    // check episode subtitle minio status 
    if (subtitle.status === RSS_SUBTITLE_STATUS.COMPLETE) {
        await deleteMinioObject(subtitle.minioLink);
    }
    const deleted = await deleteEpisodeSubtitleFileInternal(subtitle);
    // delete episode subtitle from repository
    deleted !== 0 || await rssSubtitleRep.deleteOneById(subtitle.id);
}

/**
 * 删除字幕对应的本地物理文件并标记状态
 * @param {number} subtitleId - 字幕 ID
 * @returns {Promise<void>}
 */
export async function deleteEpisodeSubtitleFile(subtitleId) {
    // get episode subtitle from repository
    const subtitle = await rssSubtitleRep.selectOneById(subtitleId);
    subtitle || __throwMessage('Episode subtitle not exists.');
    const deleted = await deleteEpisodeSubtitleFileInternal(subtitle);
    deleted !== 0 || await rssSubtitleRep.updateSubtitleFileStatusById(subtitleId, RSS_SUBTITLE_FILE_STATUS.REMOVED);
}

/**
 * 重新扫描并回填 ASS 字幕中引用的字体列表
 * @param {number} subtitleId - 字幕 ID
 * @returns {Promise<void>}
 */
export async function recalculateEpisodeSubtitleFonts(subtitleId) {
    // get episode subtitle from repository
    const subtitle = await rssSubtitleRep.selectOneById(subtitleId);
    subtitle || __throwMessage('Episode subtitle not exists.');
    const { minioLink } = subtitle;
    __isNotBlank(minioLink) || __throwMessage('Episode subtitle minio link is blank.');
    if (minioLink.endsWith('.ass')) {
        const fonts = await getMinioAssFonts(minioLink);
        fonts && await rssSubtitleRep.updateSubtitleFontsById(subtitleId, fonts.join(','));
    }
}

/**
 * 回填替换字幕中的字体名称映射
 * @param {number} id - 字幕 ID
 * @param {Record<string, string>} backfill - 字体替换字典
 * @returns {Promise<void>}
 */
export async function backfillSubtitleFonts(id, backfill) {
    const keys = Object.keys(backfill);
    if (keys.length === 0) return;
    const subtitle = await rssSubtitleRep.selectOneById(id);
    if (!subtitle) return;
    const fonts = String(subtitle?.fonts ?? '').split(',');
    if (fonts.length === 0) return;
    const mapped = fonts.map(f => keys.includes(f) ? backfill[f] : f);
    await rssSubtitleRep.updateSubtitleFontsById(id, mapped.join(','));
}

/**
 * 内部删除字幕本地临时物理文件
 * @param {Object} subtitle - 字幕对象
 * @returns {Promise<number>} 执行状态码
 */
async function deleteEpisodeSubtitleFileInternal(subtitle) {
    // check episode subtitle file status 
    const fileStatus = subtitle.fileStatus;
    if (fileStatus === RSS_SUBTITLE_FILE_STATUS.REMOVED) return 0;
    const rootPath = subtitle.rootPath;
    const fileName = subtitle.fileName;
    if (__isAnyBlank(rootPath, fileName)) return 1;
    const filePath = path.join(rootPath, fileName);
    // delete episode subtitle file
    return await removeRemoteFiles([filePath]);
}

/**
 * 上传单条字幕至 MinIO 并维护状态
 * @param {string} filePath - 本地物理路径
 * @param {string} minioLink - 目标 MinIO 路径
 * @param {number} subtitleId - 字幕 ID
 * @returns {Promise<boolean>}
 */
async function uploadSubtitleToMinio(filePath, minioLink, subtitleId) {
    await rssSubtitleRep.updateSubtitleStatusById(subtitleId, RSS_SUBTITLE_STATUS.UPLOADING);
    const result = await uploadFileToMinio(filePath, minioLink);
    const complete = result === 0;
    const status = complete ? RSS_SUBTITLE_STATUS.COMPLETE : RSS_SUBTITLE_STATUS.FAILED;
    await rssSubtitleRep.updateSubtitleStatusById(subtitleId, status);
    return complete;
}

/**
 * 调用远端命令将字幕文件复制上传到 MinIO
 * @param {string} resourcePath - 本地物理路径
 * @param {string} minioLink - 目标 MinIO 路径
 * @returns {Promise<number>}
 */
async function uploadFileToMinio(resourcePath, minioLink) {
    const client = getMinioClient();
    if (!client?.ready()) {
        logAndPushNotification(`Upload subtitle minio object failed. Cause client not ready.`);
        return -1;
    }
    const suitableMinioLink = client.generateSuitableMinioLink(minioLink);
    return await copyRemoteFileToMinio(resourcePath, suitableMinioLink);
}

/**
 * 将 MinIO 上的 SRT 字幕转码为 WebVTT 格式
 * @param {string} [srtMinioLink=''] - 原 SRT MinIO 路径
 * @returns {Promise<string|null>} 转码后 VTT MinIO 路径
 */
async function convertMinioSrtToVtt(srtMinioLink = '') {
    if (__isBlank(srtMinioLink) || !srtMinioLink?.endsWith('.srt')) return null;
    const client = getMinioClient();
    if (!client?.ready()) return null;
    const vttMinioLink = srtMinioLink.substring(0, srtMinioLink.length - 4) + '.vtt';
    __log.info(`[RSS Subtitle] Ready to convert minio file srt to vtt. ${srtMinioLink} -> ${vttMinioLink}`);
    try {
        const dataStream = await client.getObject(srtMinioLink);
        let srtContent = '';
        for await (const chunk of dataStream) {
            srtContent += chunk.toString();
        }
        const vttContent = 'WEBVTT\n\n' + srtContent.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
        const vttBuffer = Buffer.from(vttContent, 'utf-8');
        const res = await client.putObject(vttMinioLink, vttBuffer, { 'Content-Type': 'text/vtt' });
        if (res) {
            __log.info(`[RSS Subtitle] Convert minio file srt to vtt success.`);
            await client.deleteObject(srtMinioLink);
            return vttMinioLink;
        }
    } catch (error) {
        __log.error(`[RSS Subtitle] Convert minio file srt to vtt failed.`, error);
    }
    return null;
}

/**
 * 从 MinIO 上的 ASS 字幕文件中解析出使用到的所有字体名称
 * @param {string} [minioLink=''] - ASS 字幕 MinIO 路径
 * @returns {Promise<string[]|null>} 字体名称列表
 */
async function getMinioAssFonts(minioLink = '') {
    if (__isBlank(minioLink) || !minioLink?.endsWith('.ass')) return null;
    const client = getMinioClient();
    if (!client?.ready()) return null;
    try {
        const dataStream = await client.getObject(minioLink);
        let content = '';
        for await (const chunk of dataStream) {
            content += chunk.toString();
        }

        const fontSet = new Set();

        const styleRegex = /^Style:\s*[^,]+,([^,]+)/gm;
        let match;
        while ((match = styleRegex.exec(content)) !== null) {
            fontSet.add(match[1].trim());
        }

        const inlineRegex = /\\fn([^\\}]+)/g;
        while ((match = inlineRegex.exec(content)) !== null) {
            fontSet.add(match[1].trim());
        }

        return Array.from(fontSet);
    } catch (error) {
        __log.error(`[RSS Subtitle] Get minio ass file's fonts failed.`, error);
    }
    return null;
}

/**
 * 删除 MinIO 上的指定对象
 * @param {string} minioLink
 * @returns {Promise<boolean|undefined>}
 */
async function deleteMinioObject(minioLink) {
    if (__isBlank(minioLink)) return;
    const client = getMinioClient();
    client?.ready() || __throwMessage('Minio client not ready.');
    return await client.deleteObject(minioLink);
}

/**
 * 记录日志并推送前端通知
 * @param {string} message - 消息内容
 * @param {number|string} [id] - 业务 ID
 */
function logAndPushNotification(message, id) {
    const msg = (__isNotBlank(id) ? `[${id}] ` : '') + `${message}`;
    __log.error(msg);
    const errorSummary = sanitizeAlertSummary(msg);
    pushNotification({
        event: NOTIFICATION_EVENT.ANIME_RSS_TASK,
        title: '番剧字幕上传 MinIO 失败告警',
        message: errorSummary,
        extra: {
            action: 'subtitle-upload-failed',
            level: NOTIFICATION_LEVEL.ERROR,
            stage: 'subtitle-upload',
            errorCode: 'MINIO_CLIENT_NOT_READY',
            ...(id !== undefined && id !== null ? { subtitleId: id } : {}),
            errorSummary
        }
    }, 'RssSubtitleService');
}