import { defineRoutes } from '#utils/defineUtil.js';
import apiMethodConst from '#constants/apiMethodConst.js';
import videoTagMapRep from '#modules/media/repository/videoTagMapRep.js';
import { allowLanCIDR as allowCIDR } from '#constants/allowHostsConst.js';
import { NEED_AUTH_CLIENT } from '#common/constants/authorizationConst.js';
import { managementSupporter } from '#modules/media/supporter/mediaCheckSupporter.js';

const { POST } = apiMethodConst;
const { needSecret } = managementSupporter;

/**
 * 媒体后台标签映射管理路由模块 (`/media/manage/videosTagMapping/*`)
 */
export default defineRoutes({
    basePath: "/media/manage/videosTagMapping",

    /**
     * 清理孤儿脏 video_tag_map 映射记录
     */
    "/clean": {
        method: POST,
        needSecret,
        needAuth: { clients: [NEED_AUTH_CLIENT.MANAGE, NEED_AUTH_CLIENT.API_POST] },
        allowCIDR,
        callback: async () => {
            const deletedVideoIds = await videoTagMapRep.deleteDirtyVideoTagMapping();
            __log.info("[Video Tags Mapping] Cleaned mappings: ", deletedVideoIds);
            return { rows: deletedVideoIds?.length ?? 0 };
        }
    }
});
