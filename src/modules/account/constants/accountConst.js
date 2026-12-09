/**
 * 账号状态与资料校验常量（Code-First）
 */

export const USER_STATUS = Object.freeze({
    ACTIVE: 'active',
    DISABLED: 'disabled'
});

export const VALID_USER_STATUSES = Object.freeze(Object.values(USER_STATUS));

/**
 * 登录名严格白名单：2~50 位，字母或数字开头，仅允许字母、数字与下划线
 */
export const UNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_]{1,49}$/;

/**
 * 展示昵称禁止字符：ASCII 控制字符、DEL、零宽字符与 Unicode 双向排版控制字符
 */
export const NICKNAME_FORBIDDEN_PATTERN = /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\ufeff]/;

export const NICKNAME_MAX_LENGTH = 32;

/**
 * 校验并规范化登录名（供创建用户与管理员修改登录名共用；登录接口不加此白名单以兼容极端历史账号）
 * @param {any} rawUname
 * @returns {string}
 */
export function normalizeAndValidateUname(rawUname) {
    const uname = typeof rawUname === 'string' ? rawUname.trim() : '';
    if (!UNAME_PATTERN.test(uname)) {
        __throwMessage(
            'Invalid username (2-50 chars, must start with a letter or digit, only letters, digits, and underscores allowed).',
            -1,
            400
        );
    }
    return uname;
}

/**
 * 校验并规范化展示昵称（空字符串/null 时重置为 fallbackUname）
 * @param {any} rawNickname
 * @param {string} [fallbackUname='']
 * @returns {string}
 */
export function normalizeAndValidateNickname(rawNickname, fallbackUname = '') {
    if (rawNickname === undefined || rawNickname === null) {
        return String(fallbackUname || '').trim();
    }
    if (typeof rawNickname !== 'string') {
        __throwMessage('Invalid nickname.', -1, 400);
    }
    const trimmed = rawNickname.trim();
    if (!trimmed) {
        return String(fallbackUname || '').trim();
    }
    if (trimmed.length > NICKNAME_MAX_LENGTH) {
        __throwMessage(`Nickname cannot exceed ${NICKNAME_MAX_LENGTH} characters.`, -1, 400);
    }
    if (NICKNAME_FORBIDDEN_PATTERN.test(trimmed)) {
        __throwMessage('Nickname contains forbidden control or invisible characters.', -1, 400);
    }
    return trimmed;
}

/**
 * 解析展示名（优先 nickname，回退 uname）
 * @param {string|null|undefined} nickname
 * @param {string|null|undefined} uname
 * @returns {string}
 */
export function resolveDisplayName(nickname, uname) {
    const cleanNick = typeof nickname === 'string' ? nickname.trim() : '';
    const cleanUname = typeof uname === 'string' ? uname.trim() : '';
    return cleanNick || cleanUname;
}

/**
 * 头像文件扩展名到 MIME 的白名单映射
 */
export const AVATAR_EXT_TO_MIME = Object.freeze({
    webp: 'image/webp',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg'
});

const AVATAR_VERSION_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;

/**
 * 根据 uid 与 avatarVersion 生成前端可拼接的相对头像代理路径
 * @param {number|string} uid
 * @param {string|null|undefined} avatarVersion
 * @returns {string|null}
 */
export function buildAvatarUrl(uid, avatarVersion) {
    const numUid = Number(uid);
    const cleanVer = typeof avatarVersion === 'string' ? avatarVersion.trim() : '';
    if (!Number.isInteger(numUid) || numUid <= 0 || !cleanVer) {
        return null;
    }
    return `/auth/avatar/${numUid}?v=${encodeURIComponent(cleanVer)}`;
}

/**
 * 从单列 avatar_minio_link（如 `/avatar/1/9f86d081884c3a1b.webp`）派生 avatarVersion / avatarMime / avatarUrl
 * @param {number|string} uid
 * @param {string|null|undefined} rawMinioLink
 * @returns {{
 *   avatarMinioLink: string|null,
 *   avatarVersion: string|null,
 *   avatarMime: string|null,
 *   avatarUrl: string|null
 * }}
 */
export function parseAvatarMeta(uid, rawMinioLink) {
    const cleanLink = typeof rawMinioLink === 'string' ? rawMinioLink.trim() : '';
    if (!cleanLink) {
        return {
            avatarMinioLink: null,
            avatarVersion: null,
            avatarMime: null,
            avatarUrl: null
        };
    }

    const lastSlash = cleanLink.lastIndexOf('/');
    const fileName = lastSlash >= 0 ? cleanLink.slice(lastSlash + 1) : cleanLink;
    const lastDot = fileName.lastIndexOf('.');
    if (lastDot <= 0 || lastDot === fileName.length - 1) {
        return {
            avatarMinioLink: cleanLink,
            avatarVersion: null,
            avatarMime: null,
            avatarUrl: null
        };
    }

    const version = fileName.slice(0, lastDot);
    const ext = fileName.slice(lastDot + 1).toLowerCase();
    const mime = AVATAR_EXT_TO_MIME[ext] || null;

    if (!AVATAR_VERSION_PATTERN.test(version) || !mime) {
        return {
            avatarMinioLink: cleanLink,
            avatarVersion: null,
            avatarMime: mime,
            avatarUrl: null
        };
    }

    return {
        avatarMinioLink: cleanLink,
        avatarVersion: version,
        avatarMime: mime,
        avatarUrl: buildAvatarUrl(uid, version)
    };
}
