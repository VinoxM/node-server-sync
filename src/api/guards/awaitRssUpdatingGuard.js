import { GetterContextSubscribe } from '#core/context/subscribe.js';
import { isRssUpdating } from '#modules/anime/service/rss/rssScheduleService.js';
import { defineGuard } from '#utils/defineUtil.js';
import { GUARD_ORDER } from '../core/guards/index.js';

/** 订阅 RSS 正在更新时需拦截的 API 路径正则列表（支持热重载） */
const rssUpdatingApiRegex = new GetterContextSubscribe(
    'RssUpdatingApi',
    () => __env.get('rss.awaitRssUpdating', []).map((r) => new RegExp(r))
);

/**
 * RSS 订阅更新状态互斥业务守卫
 * 执行顺序: GUARD_ORDER.BUSINESS (位于边缘防护与 AuthEngine 之后、MessageConverter 之前)
 * 启停控制: 由配置 `rss.awaitRssUpdating` 动态热控（为空时自动跳过）
 */
export default defineGuard({
    name: 'awaitRssUpdating',
    order: GUARD_ORDER.BUSINESS,
    enabled: () => rssUpdatingApiRegex.getValue().length > 0,
    check: (req) => {
        if (isRssUpdating() && rssUpdatingApiRegex.getValue().some((r) => r.test(req.path))) {
            throw { code: -5, msg: 'Rss is updating.' };
        }
    }
});
