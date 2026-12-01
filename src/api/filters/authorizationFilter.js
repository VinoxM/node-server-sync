import { API_FILTER_ORDER } from "#constants/filterOrderConst.js";
import { decodeAuthorization } from "#modules/authorization/authorizationService.js";
import { defineFilter } from "#utils/defineUtil.js";

/**
 * 构造供 needAuth.when / needAuth.verify 使用的不可变请求上下文
 * 注：先浅拷贝再冻结，避免直接冻结原始 req.headers / req.query / req.params 影响后续中间件
 * @param {import('#types/routeTypes.d.ts').ApiRequest} req
 * @returns {import('#types/routeTypes.d.ts').ApiAuthRequestContext}
 */
const createAuthRequestContext = (req) => Object.freeze({
    requestHeaders: Object.freeze({ ...(req.headers ?? {}) }),
    requestQuery: Object.freeze({ ...(req.query ?? {}) }),
    requestParams: Object.freeze({ ...(req.params ?? {}) })
});

/**
 * 用户鉴权过滤器
 * 优先级: -79
 * 作用: 当路由配置了 needAuth 时，按需执行前置条件断言 (when)、解析 Bearer Token 校验客户端白名单，
 * 并可选执行后置权限校验 (verify)，校验通过后注入 `req.userInfo`
 */
export default defineFilter({
    order: API_FILTER_ORDER.AUTHORIZATION,
    doFilter: async (resolve, reject, complete, { req, res, config }) => {
        const { needAuth } = config;
        if (needAuth !== undefined && needAuth !== null) {
            const needAuthBooleanFlag = typeof needAuth === 'boolean' && needAuth;
            const needAuthObjectFlag = typeof needAuth === 'object';
            const hasClientsLimit = needAuthObjectFlag && __isNotEmptyArray(needAuth.clients);
            const hasWhen = needAuthObjectFlag && __isFunction(needAuth.when);
            const hasVerify = needAuthObjectFlag && __isFunction(needAuth.verify);

            if (needAuthBooleanFlag || hasClientsLimit || hasWhen || hasVerify) {
                const authReqCtx = (hasWhen || hasVerify) ? createAuthRequestContext(req) : null;
                if (hasWhen && !needAuth.when(authReqCtx)) {
                    return resolve({ req, res, config });
                }

                const userInfo = await decodeAuthorization(req);
                userInfo || __throwMessage('Permission denied.', -401, 401);
                if (hasClientsLimit && !needAuth.clients.includes(userInfo.clientId)) {
                    __throwMessage('Permission denied.', -401, 401);
                }
                if (hasVerify) {
                    const verifyCtx = Object.freeze({
                        ...authReqCtx,
                        userInfo: Object.freeze({ ...userInfo })
                    });
                    const passed = await needAuth.verify(verifyCtx);
                    passed || __throwMessage('Permission denied.', -401, 401);
                }
                req.userInfo = userInfo;
            }
        }
        resolve({ req, res, config });
    },
});