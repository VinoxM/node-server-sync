import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import videoTagMapRep from '#modules/media/repository/videoTagMapRep.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { PERMISSION } from '#modules/account/constants/permissionConst.js';
import { authPermission } from '#modules/account/utils/authPolicyUtil.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const { needSecret } = managementSupporter;

/**
 * 媒体后台标签映射管理路由模块 (`/media/manage/tag/*`)
 */
export default defineRoutes({
    basePath: '/media/manage/tag',
    defaults: {
        allowCIDR,
        needSecret,
        needAuth: authPermission([NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.API_POST], PERMISSION.MEDIA_MANAGE)
    },

    /**
     * 清理孤儿脏 video_tag_map 映射记录
     */
    '/cleanTagMapping': {
        method: POST,
        callback: async () => {
            const deletedVideoIds = await videoTagMapRep.deleteDirtyVideoTagMapping();
            __log.info('[Video Tags Mapping] Cleaned mappings: ', deletedVideoIds);
            return { rows: deletedVideoIds?.length ?? 0 };
        }
    }
});
