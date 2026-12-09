import crypto from 'node:crypto';
import { getMinioClient } from '#core/instance/minioClient.js';
import { validateAvatarImageBuffer } from '#utils/imageHeaderUtil.js';
import { buildAvatarUrl } from '../constants/accountConst.js';
import accountRep from '../repository/accountRep.js';
import { invalidateUserAccessCache, resolveUserAccess } from './rbacService.js';

const DEFAULT_AVATAR_BUCKET = 'avatar';
const DEFAULT_AVATAR_MAX_BYTES = 256 * 1024;
const DEFAULT_AVATAR_MIN_DIM = 16;
const DEFAULT_AVATAR_MAX_DIM = 512;

function getAvatarConfig() {
    const cfg = __env?.get?.('account.avatar', {}) || {};
    const rawBucket = typeof cfg.bucket === 'string' ? cfg.bucket.trim().replace(/^\/+|\/+$/g, '') : '';
    const maxBytes = Number(cfg.maxBytes);
    const minDimension = Number(cfg.minDimension);
    const maxDimension = Number(cfg.maxDimension);
    return {
        bucket: rawBucket || DEFAULT_AVATAR_BUCKET,
        maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_AVATAR_MAX_BYTES,
        minDimension: Number.isFinite(minDimension) && minDimension > 0 ? minDimension : DEFAULT_AVATAR_MIN_DIM,
        maxDimension: Number.isFinite(maxDimension) && maxDimension > 0 ? maxDimension : DEFAULT_AVATAR_MAX_DIM
    };
}

function resolveMinioClient(options = {}) {
    return options?.minioClient || getMinioClient();
}

function isMinioNotFoundError(err) {
    const code = String(err?.code || '');
    return code === 'NotFound' || code === 'NoSuchKey' || code === 'NoSuchBucket' || Number(err?.statusCode) === 404;
}

function pickUploadedAvatarFile(files) {
    if (!Array.isArray(files) || files.length === 0) {
        return null;
    }
    return files.find((item) => item?.field === 'avatar') || files[0] || null;
}

function generateAvatarVersion(buffer) {
    const digest = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 12);
    const nonce = crypto.randomBytes(2).toString('hex');
    return `${digest}${nonce}`;
}

function isIfNoneMatchHit(ifNoneMatchHeader, etag) {
    if (typeof ifNoneMatchHeader !== 'string' || !ifNoneMatchHeader.trim()) {
        return false;
    }
    const candidates = ifNoneMatchHeader.split(',').map((s) => s.trim());
    return candidates.some((candidate) => candidate === '*' || candidate === etag || candidate === `W/${etag}`);
}

/**
 * 幂等清理指定 MinIO 头像对象（对象不存在视为已清理；异常仅记 warn 不中断主流程）
 * @param {string|null|undefined} minioLink
 * @param {{ minioClient?: any }} [options={}]
 * @returns {Promise<boolean>}
 */
export async function purgeUserAvatarByLink(minioLink, options = {}) {
    const cleanLink = typeof minioLink === 'string' ? minioLink.trim() : '';
    if (!cleanLink) {
        return false;
    }
    const client = resolveMinioClient(options);
    if (!client?.ready?.()) {
        __log?.warn?.(`[AccountAvatar] MinIO client not ready, skip deleting avatar object: ${cleanLink}`);
        return false;
    }
    try {
        await client.deleteObject(cleanLink);
        return true;
    } catch (err) {
        if (isMinioNotFoundError(err)) {
            return true;
        }
        __log?.warn?.(`[AccountAvatar] Failed to delete MinIO avatar object (${cleanLink}):`, err?.message || err);
        return false;
    }
}

/**
 * 上传或更换当前用户头像（零原生依赖魔数/尺寸强校验 → MinIO 落盘 → 写库 → 异步清理旧头像）
 * @param {number} uid
 * @param {Array<{ field?: string, data?: Buffer, mimetype?: string, size?: number }>} files
 * @param {{ minioClient?: any }} [options={}]
 * @returns {Promise<{ uid: number, avatarVersion: string, avatarUrl: string }>}
 */
export async function uploadMyAvatar(uid, files, options = {}) {
    const numUid = Number(uid);
    if (!Number.isInteger(numUid) || numUid <= 0) {
        __throwMessage('Permission denied.', -401, 401);
    }

    const user = await accountRep.selectById(numUid);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }

    const file = pickUploadedAvatarFile(files);
    if (!file || !Buffer.isBuffer(file.data)) {
        __throwMessage('Avatar image file is required.', -1, 400);
    }

    const config = getAvatarConfig();
    const inspected = validateAvatarImageBuffer(file.data, {
        maxBytes: config.maxBytes,
        minDimension: config.minDimension,
        maxDimension: config.maxDimension
    });

    const client = resolveMinioClient(options);
    if (!client?.ready?.()) {
        __throwMessage('Avatar storage is temporarily unavailable.', -1, 503);
    }

    const avatarVersion = generateAvatarVersion(file.data);
    const newMinioLink = `/${config.bucket}/${numUid}/${avatarVersion}.${inspected.ext}`;
    const oldMinioLink = user.avatarMinioLink || null;

    try {
        await client.putObject(
            newMinioLink,
            file.data,
            { 'Content-Type': inspected.mime },
            { autoCreateBucket: true }
        );
    } catch (err) {
        __log?.error?.(`[AccountAvatar] Failed to upload avatar to MinIO (${newMinioLink}):`, err?.message || err);
        __throwMessage('Failed to store avatar image.', -1, 500);
    }

    try {
        const rows = await accountRep.updateAvatarMinioLinkById(numUid, newMinioLink);
        if (rows === 0) {
            __throwMessage('Failed to update user avatar.', -1, 500);
        }
    } catch (err) {
        // 数据库写入失败时回滚清理刚上传的新对象，防止孤儿文件
        await purgeUserAvatarByLink(newMinioLink, { minioClient: client });
        throw err;
    }

    invalidateUserAccessCache(numUid);

    if (oldMinioLink && oldMinioLink !== newMinioLink) {
        // 异步清理历史旧对象，不阻塞主响应
        Promise.resolve().then(() => purgeUserAvatarByLink(oldMinioLink, { minioClient: client }));
    }

    return {
        uid: numUid,
        avatarVersion,
        avatarUrl: buildAvatarUrl(numUid, avatarVersion)
    };
}

/**
 * 移除当前用户自定义头像并恢复默认首字母占位
 * @param {number} uid
 * @param {{ minioClient?: any }} [options={}]
 * @returns {Promise<{ uid: number, avatarVersion: null, avatarUrl: null }>}
 */
export async function deleteMyAvatar(uid, options = {}) {
    const numUid = Number(uid);
    if (!Number.isInteger(numUid) || numUid <= 0) {
        __throwMessage('Permission denied.', -401, 401);
    }

    const user = await accountRep.selectById(numUid);
    if (!user) {
        __throwMessage('User not found.', -1, 404);
    }

    const oldMinioLink = user.avatarMinioLink || null;
    if (oldMinioLink) {
        await accountRep.updateAvatarMinioLinkById(numUid, null);
        invalidateUserAccessCache(numUid);
        const client = resolveMinioClient(options);
        Promise.resolve().then(() => purgeUserAvatarByLink(oldMinioLink, { minioClient: client }));
    }

    return {
        uid: numUid,
        avatarVersion: null,
        avatarUrl: null
    };
}

/**
 * 公开只读流式代理输出用户当前最新头像：
 * - 始终按 uid 读取当前最新 avatar_minio_link（?v= 仅作为 Cache Buster 判定缓存策略，不定位历史对象）
 * - ?v 匹配当前 avatarVersion -> Cache-Control: public, max-age=31536000, immutable
 * - ?v 缺失或为旧版本码 -> 仍返回最新头像，降级为 Cache-Control: public, max-age=60（无 immutable）
 * - 命中 If-None-Match ETag -> 304 Not Modified（零 MinIO 回源）
 * @param {number|string} uid
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req
 * @param {import('#types/routeTypes.d.ts').ApiResponse} res
 * @param {{ minioClient?: any }} [options={}]
 */
export async function streamUserAvatar(uid, req, res, options = {}) {
    const numUid = Number(uid);
    if (!Number.isInteger(numUid) || numUid <= 0) {
        __throwMessage('Not found.', -404, 404);
    }

    const access = await resolveUserAccess(numUid);
    if (!access.exists || !access.avatarMinioLink || !access.avatarVersion) {
        __throwMessage('Not found.', -404, 404);
    }

    const etag = `"avatar-${numUid}-${access.avatarVersion}"`;
    const requestedVersion = typeof req?.query?.v === 'string' ? req.query.v.trim() : '';
    const cacheControl = requestedVersion && requestedVersion === access.avatarVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=60';

    if (isIfNoneMatchHit(req?.headers?.['if-none-match'], etag)) {
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', cacheControl);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.status(304).end();
        res.__customPiped = true;
        return;
    }

    const client = resolveMinioClient(options);
    if (!client?.ready?.()) {
        __throwMessage('Not found.', -404, 404);
    }

    try {
        const stat = await client.getObjectStat(access.avatarMinioLink);
        const contentType = access.avatarMime || stat?.metaData?.['content-type'] || 'image/webp';
        res.setHeader('Content-Type', contentType);
        if (stat?.size !== undefined && stat?.size !== null) {
            res.setHeader('Content-Length', stat.size);
        }
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', cacheControl);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

        const dataStream = await client.getObject(access.avatarMinioLink);
        dataStream.pipe(res);
        dataStream.on('error', (err) => {
            __log?.error?.(`[AccountAvatar] Read minio object stream failed (${access.avatarMinioLink}):`, err?.message || err);
            if (!res.headersSent) {
                res.status(500).send('Server error.');
            }
        });
        res.__customPiped = true;
    } catch (err) {
        if (isMinioNotFoundError(err)) {
            __throwMessage('Not found.', -404, 404);
        }
        __log?.error?.(`[AccountAvatar] Get minio avatar object failed (${access.avatarMinioLink}):`, err?.message || err);
        __throwMessage('Not found.', -404, 404);
    }
}
