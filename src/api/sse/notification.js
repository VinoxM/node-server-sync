import { defineSSEChannel } from '#utils/defineUtil.js';
import {
    NOTIFICATION_CHANNEL,
    NOTIFICATION_SCOPE_TYPE
} from '#modules/notification/constants/notificationConst.js';
import { getAccessibleNotifications } from '#modules/notification/service/notificationService.js';
import { resolveUserAccess } from '#modules/account/service/rbacService.js';
import { authAuthenticated } from '#modules/account/utils/authPolicyUtil.js';
import { hasAllPermissions } from '#modules/account/utils/rbacUtil.js';

function parseLastIdFromRequest(req) {
    const headerVal = req?.headers?.['last-event-id'];
    const raw = req?.body?.lastId ?? headerVal ?? req?.query?.lastId ?? 0;
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseChannelsFromRequest(req) {
    const raw = req?.body?.channels ?? req?.query?.channels;
    if (Array.isArray(raw)) {
        const clean = raw.map((c) => String(c || '').trim()).filter(Boolean);
        return clean.length > 0 ? clean : null;
    }
    if (typeof raw === 'string' && raw.trim()) {
        const clean = raw.split(',').map((c) => c.trim()).filter(Boolean);
        return clean.length > 0 ? clean : null;
    }
    return null;
}

/**
 * 统一用户认证与受众路由通知 SSE 频道（经 `POST /events/notification` 接入，禁止从无鉴权 `GET /events` 接入）
 */
export default defineSSEChannel({
    channel: NOTIFICATION_CHANNEL.NOTIFICATION,
    allowPublicEntry: false,
    needAuth: authAuthenticated(),
    rawData: true,
    validator: (req) => Boolean((req?.actor?.uid ?? req?.userInfo?.id) > 0),
    onConnected: async (client) => {
        const uid = client.getUid();
        if (!uid) {
            client.close();
            return;
        }
        const req = client.getRequest();
        const lastId = parseLastIdFromRequest(req);
        const channels = parseChannelsFromRequest(req);
        const rawLimit = Number.parseInt(String(req?.body?.limit ?? req?.query?.limit ?? 20), 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 50) : 20;

        if (channels) {
            client.setMeta('channels', new Set(channels));
        }

        const access = await resolveUserAccess(uid);
        if (!access.exists || !access.isActive) {
            client.close();
            return;
        }
        const items = await getAccessibleNotifications({
            uid,
            permissions: access.permissions,
            hasWildcard: access.hasWildcard,
            channels,
            lastId,
            limit
        });

        for (const item of items) {
            if (client.isClosed()) break;
            client.emitEvent(item.event, {
                id: item.id,
                channel: item.channel,
                event: item.event,
                title: item.title,
                message: item.message,
                extra: item.extra,
                createTime: item.createTime,
                createBy: item.createBy
            }, { eventId: item.id, skipCanWrite: true });
        }
    },
    canWrite: async (_query, opts, client) => {
        if (!opts || client.isClosed()) return false;
        const uid = client.getUid();
        if (!uid) return false;

        const subscribedChannels = client.getMeta('channels');
        if (subscribedChannels && opts.logicalChannel && !subscribedChannels.has(opts.logicalChannel)) {
            return false;
        }

        const { scopeType, scopeValue } = opts;
        const access = await resolveUserAccess(uid);
        if (!access.exists || !access.isActive) {
            client.close();
            return false;
        }
        if (scopeType === NOTIFICATION_SCOPE_TYPE.BROADCAST) {
            return true;
        }
        if (scopeType === NOTIFICATION_SCOPE_TYPE.USER) {
            return Number(scopeValue) === uid;
        }
        if (scopeType === NOTIFICATION_SCOPE_TYPE.PERMISSION) {
            return hasAllPermissions(access.permissions, scopeValue);
        }
        return false;
    }
});
