import apiHeaderConst, { defaultSecret } from '#constants/apiHeaderConst.js';
import { checkHeaderKeyValue } from '#utils/preCheckUtil.js';

function getDefaultSecret() {
    return __env.get('api.defaultSecret', defaultSecret);
}

/**
 * Credential Guard: 通信签名 Secret 校验守卫
 * 注：ignoreSecret === true 的路由在启动编译期已直接裁剪跳过本守卫
 * @type {import('#types/lifecycleTypes.d.ts').ApiGuardFn}
 */
export function needSecretGuard(req, _res, route) {
    const config = route?.config;
    if (config?.ignoreSecret) {
        return;
    }
    const secretSource = config?.needSecret ?? getDefaultSecret;
    const expectedSecret = typeof secretSource === 'function' ? secretSource() : secretSource;
    if (expectedSecret) {
        checkHeaderKeyValue(req, apiHeaderConst.SECRET, btoa(expectedSecret));
    }
}
