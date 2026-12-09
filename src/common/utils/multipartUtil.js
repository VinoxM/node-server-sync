const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'latin1');

/**
 * 解析 RFC 5987 编码的文件名（如 filename*=UTF-8''avatar%201.webp）
 * @param {string} headers
 * @returns {string|null}
 */
function parseFilename(headers) {
    const extMatch = headers.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
    if (extMatch) {
        try {
            return decodeURIComponent(extMatch[1].trim().replace(/^"|"$/g, ''));
        } catch {
            return extMatch[1].trim().replace(/^"|"$/g, '');
        }
    }
    const basicMatch = headers.match(/filename\s*=\s*"([^"]*)"/i);
    if (basicMatch) {
        return basicMatch[1];
    }
    return null;
}

/**
 * 剥离 part 主体末尾紧邻下一个 boundary 前的单个 `\r\n`
 * @param {Buffer} slice
 * @returns {Buffer}
 */
function stripTrailingCrlf(slice) {
    if (slice.length >= 2 && slice[slice.length - 2] === 0x0d && slice[slice.length - 1] === 0x0a) {
        return slice.subarray(0, slice.length - 2);
    }
    return slice;
}

/**
 * 解析 multipart/form-data 二进制数据流（纯 Buffer 字节切片，无损保留文件原始字节）
 * @param {Buffer} buffer - 原始请求体 Buffer 数据
 * @param {string} boundary - multipart 请求头中的 boundary 分隔标识
 * @returns {{
 *   files: Array<{
 *     field: string,
 *     originalname: string,
 *     mimetype: string,
 *     size: number,
 *     data: Buffer
 *   }>,
 *   fields: Record<string, string>
 * }} 解析出的文件列表与普通字段键值对对象
 */
export function parseMultipart(buffer, boundary) {
    const fields = {};
    const files = [];

    if (!Buffer.isBuffer(buffer) || buffer.length === 0 || typeof boundary !== 'string' || !boundary.trim()) {
        return { files, fields };
    }

    const cleanBoundary = boundary.trim().replace(/^"|"$/g, '');
    if (!cleanBoundary) {
        return { files, fields };
    }

    const delimiter = Buffer.from(`--${cleanBoundary}`, 'latin1');
    let cursor = buffer.indexOf(delimiter, 0);

    while (cursor !== -1) {
        let partStart = cursor + delimiter.length;

        // 遇到结束分隔符 `--boundary--` 立即停止（忽略 epilogue）
        if (partStart + 1 < buffer.length && buffer[partStart] === 0x2d && buffer[partStart + 1] === 0x2d) {
            break;
        }

        // 跳过分隔符紧随的 CRLF（或容错 LF）
        if (partStart + 1 < buffer.length && buffer[partStart] === 0x0d && buffer[partStart + 1] === 0x0a) {
            partStart += 2;
        } else if (partStart < buffer.length && buffer[partStart] === 0x0a) {
            partStart += 1;
        }

        const nextDelimiter = buffer.indexOf(delimiter, partStart);
        if (nextDelimiter === -1) {
            break;
        }

        const part = buffer.subarray(partStart, nextDelimiter);
        const headersEnd = part.indexOf(HEADER_SEPARATOR);

        if (headersEnd !== -1) {
            const headers = part.subarray(0, headersEnd).toString('utf8');
            const rawContent = stripTrailingCrlf(part.subarray(headersEnd + HEADER_SEPARATOR.length));

            const nameMatch = headers.match(/Content-Disposition:[^\r\n]*?\bname\s*=\s*"([^"]+)"/i);
            if (nameMatch) {
                const fieldName = nameMatch[1];
                const filename = parseFilename(headers);

                if (filename !== null) {
                    const contentTypeMatch = headers.match(/^Content-Type:\s*([^\r\n]+)/im);
                    const contentType = contentTypeMatch ? contentTypeMatch[1].trim() : 'application/octet-stream';
                    const contentData = Buffer.from(rawContent);
                    files.push({
                        field: fieldName,
                        originalname: filename,
                        mimetype: contentType,
                        size: contentData.length,
                        data: contentData
                    });
                } else {
                    fields[fieldName] = rawContent.toString('utf8');
                }
            }
        }

        cursor = nextDelimiter;
    }

    return { files, fields };
}
