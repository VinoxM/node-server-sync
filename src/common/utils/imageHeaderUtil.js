/**
 * 零原生依赖图像二进制魔数与分辨率头校验工具
 * 仅白名单放行 WebP / PNG / JPEG，严禁 SVG / HTML / GIF / 伪造文件头
 */

export const SUPPORTED_AVATAR_IMAGE_MIMES = Object.freeze({
    WEBP: 'image/webp',
    PNG: 'image/png',
    JPEG: 'image/jpeg'
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const JPEG_SOF_MARKERS = new Set([
    0xc0, 0xc1, 0xc2, 0xc3,
    0xc5, 0xc6, 0xc7,
    0xc9, 0xca, 0xcb,
    0xcd, 0xce, 0xcf
]);

/**
 * 解析 WebP 容器头部（支持 VP8 / VP8L / VP8X）
 * @param {Buffer} buffer
 * @returns {{ mime: string, ext: string, width: number, height: number } | null}
 */
function parseWebpHeader(buffer) {
    if (buffer.length < 16) return null;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
        return null;
    }

    let offset = 12;
    while (offset + 8 <= buffer.length) {
        const chunkType = buffer.toString('ascii', offset, offset + 4);
        const chunkSize = buffer.readUInt32LE(offset + 4);
        const dataStart = offset + 8;

        if (chunkType === 'VP8X') {
            if (chunkSize < 10 || dataStart + 10 > buffer.length) return null;
            const width = buffer.readUIntLE(dataStart + 4, 3) + 1;
            const height = buffer.readUIntLE(dataStart + 7, 3) + 1;
            return { mime: SUPPORTED_AVATAR_IMAGE_MIMES.WEBP, ext: 'webp', width, height };
        }

        if (chunkType === 'VP8 ') {
            if (chunkSize < 10 || dataStart + 10 > buffer.length) return null;
            // VP8 关键帧标识: 第 0 字节 bit0 === 0，且偏移 3..5 为固定帧同步码 0x9d 0x01 0x2a
            if (
                buffer[dataStart + 3] !== 0x9d
                || buffer[dataStart + 4] !== 0x01
                || buffer[dataStart + 5] !== 0x2a
            ) {
                return null;
            }
            const width = buffer.readUInt16LE(dataStart + 6) & 0x3fff;
            const height = buffer.readUInt16LE(dataStart + 8) & 0x3fff;
            return { mime: SUPPORTED_AVATAR_IMAGE_MIMES.WEBP, ext: 'webp', width, height };
        }

        if (chunkType === 'VP8L') {
            if (chunkSize < 5 || dataStart + 5 > buffer.length) return null;
            if (buffer[dataStart] !== 0x2f) return null;
            const bits = buffer.readUInt32LE(dataStart + 1);
            const width = (bits & 0x3fff) + 1;
            const height = ((bits >>> 14) & 0x3fff) + 1;
            return { mime: SUPPORTED_AVATAR_IMAGE_MIMES.WEBP, ext: 'webp', width, height };
        }

        // RIFF chunk 按偶数字节对齐
        const paddedSize = chunkSize + (chunkSize & 1);
        offset = dataStart + paddedSize;
    }

    return null;
}

/**
 * 解析 PNG IHDR 头部
 * @param {Buffer} buffer
 * @returns {{ mime: string, ext: string, width: number, height: number } | null}
 */
function parsePngHeader(buffer) {
    if (buffer.length < 24) return null;
    if (!buffer.subarray(0, 8).equals(PNG_MAGIC)) return null;
    if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return { mime: SUPPORTED_AVATAR_IMAGE_MIMES.PNG, ext: 'png', width, height };
}

/**
 * 解析 JPEG SOF 帧头获取宽高
 * @param {Buffer} buffer
 * @returns {{ mime: string, ext: string, width: number, height: number } | null}
 */
function parseJpegHeader(buffer) {
    if (buffer.length < 4) return null;
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return null;

    let offset = 2;
    while (offset + 4 <= buffer.length) {
        if (buffer[offset] !== 0xff) {
            return null;
        }
        while (offset < buffer.length && buffer[offset] === 0xff) {
            offset += 1;
        }
        if (offset >= buffer.length) return null;

        const marker = buffer[offset];
        offset += 1;

        // EOI 或 SOS 之后不再包含 SOF 元数据
        if (marker === 0xd9 || marker === 0xda) {
            break;
        }
        // 无长度段的独立标记（TEM / RST0..RST7 / SOI）
        if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
            continue;
        }

        if (offset + 2 > buffer.length) return null;
        const segmentLength = buffer.readUInt16BE(offset);
        if (segmentLength < 2 || offset + segmentLength > buffer.length) {
            return null;
        }

        if (JPEG_SOF_MARKERS.has(marker)) {
            if (segmentLength < 7) return null;
            const height = buffer.readUInt16BE(offset + 3);
            const width = buffer.readUInt16BE(offset + 5);
            return { mime: SUPPORTED_AVATAR_IMAGE_MIMES.JPEG, ext: 'jpg', width, height };
        }

        offset += segmentLength;
    }

    return null;
}

/**
 * 嗅探并解析受支持图像（WebP / PNG / JPEG）的真实 MIME、扩展名与像素尺寸
 * @param {Buffer} buffer
 * @returns {{ mime: string, ext: string, width: number, height: number } | null}
 */
export function inspectImageBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return null;
    }
    const info = parseWebpHeader(buffer) || parsePngHeader(buffer) || parseJpegHeader(buffer);
    if (!info || !Number.isInteger(info.width) || !Number.isInteger(info.height) || info.width <= 0 || info.height <= 0) {
        return null;
    }
    return info;
}

/**
 * 校验头像二进制 Buffer（体积、真实魔数与像素尺寸范围）
 * @param {Buffer} buffer
 * @param {{ maxBytes?: number, minDimension?: number, maxDimension?: number }} [options={}]
 * @returns {{ mime: string, ext: string, width: number, height: number, size: number }}
 */
export function validateAvatarImageBuffer(buffer, options = {}) {
    const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 256 * 1024;
    const minDimension = Number(options.minDimension) > 0 ? Number(options.minDimension) : 16;
    const maxDimension = Number(options.maxDimension) > 0 ? Number(options.maxDimension) : 512;

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        __throwMessage('Avatar image file is required.', -1, 400);
    }
    if (buffer.length > maxBytes) {
        __throwMessage(`Avatar image exceeds maximum size (${Math.round(maxBytes / 1024)}KB).`, -1, 413);
    }

    const inspected = inspectImageBuffer(buffer);
    if (!inspected) {
        __throwMessage('Unsupported image format (only valid WebP, PNG, and JPEG are allowed).', -1, 400);
    }

    if (
        inspected.width < minDimension
        || inspected.height < minDimension
        || inspected.width > maxDimension
        || inspected.height > maxDimension
    ) {
        __throwMessage(
            `Avatar image dimensions must be between ${minDimension}x${minDimension} and ${maxDimension}x${maxDimension}.`,
            -1,
            400
        );
    }

    return {
        ...inspected,
        size: buffer.length
    };
}
