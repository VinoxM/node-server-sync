/**
 * @typedef {Object} SingleAuthConfig
 * @property {Array<string>} clients
 */

/**
 * @typedef {{ [K in keyof typeof NEED_AUTH_CLIENT]: SingleAuthConfig }} NeedAuthSingleClientMap
 */

/**
 * Authorization 授权客户端枚举
 * @readonly
 * @enum {string}
 */
export const NEED_AUTH_CLIENT = {
    ANIME: 'client-anime',
    MANAGE: 'client-manage',
    MEDIA: 'client-media',
    API_POST: 'client-api-post',
    MAGIC_BOOK: 'magic-book-desktop',
    MAGIC_BOOK_PWA: 'magic-book-pwa',
    MAGIC_BOOK_ANDROID: 'magic-book-android',
    MAGIC_BOOK_VSCODE: 'magic-book-vscode'
}

function generateSingleNeedAuth(client) {
    return { clients: [client] }
}

/**
 * Authorization 授权单客户端枚举定义
 * @readonly
 * @type {NeedAuthSingleClientMap}
 */
export const needAuthSingleClient = Object.fromEntries(Object.keys(NEED_AUTH_CLIENT).map(client => ([client, generateSingleNeedAuth(NEED_AUTH_CLIENT[client])])))

/**
 * Magic Book 全端客户端白名单（桌面端 + PWA + Android + VS Code）
 * @readonly
 * @type {ReadonlyArray<string>}
 */
export const MAGIC_BOOK_ALL_CLIENTS = Object.freeze([
    NEED_AUTH_CLIENT.MAGIC_BOOK,
    NEED_AUTH_CLIENT.MAGIC_BOOK_PWA,
    NEED_AUTH_CLIENT.MAGIC_BOOK_ANDROID,
    NEED_AUTH_CLIENT.MAGIC_BOOK_VSCODE
])

/**
 * Magic Book 多端共享鉴权配置
 * @readonly
 * @type {SingleAuthConfig}
 */
export const needAuthMagicBookAll = Object.freeze({
    clients: MAGIC_BOOK_ALL_CLIENTS
})