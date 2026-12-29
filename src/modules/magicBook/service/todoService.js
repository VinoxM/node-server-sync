import todoTabRep from '../repository/todoTabRep.js';
import todoItemRep from '../repository/todoItemRep.js';
import syncChangelogRep from '../repository/syncChangelogRep.js';
import { assertDeviceAuthorized, touchDeviceActiveTime } from '#modules/account/service/userDeviceService.js';
import {
    SYNC_ENTITY_TYPE,
    TODO_CONFIG,
    TODO_ERROR_CODE
} from '../constants/magicBookConst.js';

const dbName = 'magic_book';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 解析待办变更载荷为纯对象
 * @param {any} rawValue
 * @returns {object|null}
 */
const parsePayloadObject = (rawValue) => {
    if (rawValue === null || rawValue === undefined || rawValue === '') {
        return null;
    }
    if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
        return rawValue;
    }
    if (typeof rawValue === 'string') {
        try {
            const parsed = JSON.parse(rawValue);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
};

/**
 * 归一化创建时间为 ISO 字符串与毫秒时间戳
 * @param {any} rawCreateTime
 * @returns {{ iso: string, ms: number }}
 */
const normalizeCreateTime = (rawCreateTime) => {
    if (typeof rawCreateTime === 'number' && Number.isFinite(rawCreateTime) && rawCreateTime > 0) {
        return { iso: new Date(rawCreateTime).toISOString(), ms: rawCreateTime };
    }
    if (typeof rawCreateTime === 'string' && rawCreateTime.trim()) {
        const ms = Date.parse(rawCreateTime);
        if (Number.isFinite(ms)) {
            return { iso: new Date(ms).toISOString(), ms };
        }
    }
    const now = Date.now();
    return { iso: new Date(now).toISOString(), ms: now };
};

/**
 * 判断入站变更是否被本地已落库快照的 LWW 裁决为过旧
 * @param {object|null} existing
 * @param {number} clientTimestamp
 * @param {number} clientVersion
 * @returns {boolean}
 */
const isStaleByLww = (existing, clientTimestamp, clientVersion) => {
    if (!existing) return false;
    const existingTs = Number(existing.clientTimestamp) || 0;
    const existingVer = Number(existing.clientVersion) || 0;
    if (clientTimestamp < existingTs) return true;
    if (clientTimestamp === existingTs && clientVersion < existingVer) return true;
    return false;
};

/**
 * 在事务内校验、执行 LWW 落库并追加 sync_changelog（供 syncService.pushChanges 与 todoService.importTodoBatch 共用）
 * @param {number} uid
 * @param {string} deviceId
 * @param {{ entityType: string, id: string, value?: any, isDeleted?: number|boolean, clientTimestamp?: number, clientVersion?: number }} change
 * @param {{ activeTabCount?: number, activeItemCount?: number }} quotaState
 * @param {any} tx
 * @returns {Promise<{ applied: boolean, stale?: boolean, rejected?: { id: string, reason: string } }>}
 */
export const applyTodoChangeInTx = async (uid, deviceId, change, quotaState, tx) => {
    const entityType = change.entityType;
    const id = typeof change.id === 'string' ? change.id.trim() : '';
    const isDeleted = change.isDeleted ? 1 : 0;
    const clientTimestamp = Number(change.clientTimestamp) || Date.now();

    // 1. UUID 校验
    if (!id || !UUID_REGEX.test(id)) {
        return { applied: false, rejected: { id: id || 'unknown', reason: TODO_ERROR_CODE.INVALID_UUID } };
    }

    const payload = parsePayloadObject(change.value);

    // 2. 分实体校验与归一化
    if (entityType === SYNC_ENTITY_TYPE.TODO_TAB) {
        if (!isDeleted && !payload) {
            return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.INVALID_PAYLOAD } };
        }

        const title = payload?.title !== undefined && payload?.title !== null ? String(payload.title) : '';
        const rank = payload?.rank !== undefined && payload?.rank !== null ? String(payload.rank) : '';
        const color = payload?.color !== undefined && payload?.color !== null ? String(payload.color) : '';
        const icon = payload?.icon !== undefined && payload?.icon !== null ? String(payload.icon) : '';
        const rawLinkedProfileId = payload?.linked_profile_id ?? payload?.linkedProfileId ?? null;
        const linkedProfileId = rawLinkedProfileId !== null && rawLinkedProfileId !== undefined && String(rawLinkedProfileId).length > 0
            ? String(rawLinkedProfileId)
            : null;
        const rawArchived = payload?.is_archived ?? payload?.isArchived ?? 0;
        const isArchived = Number(rawArchived);
        const clientVersion = Number(payload?.client_version ?? payload?.clientVersion ?? change.clientVersion ?? 1) || 1;
        const createTime = normalizeCreateTime(payload?.create_time ?? payload?.created_at ?? payload?.createTime);

        if (!isDeleted) {
            if (!title.trim() || !rank.trim() || ![0, 1].includes(isArchived)) {
                return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.INVALID_PAYLOAD } };
            }
            if (
                title.length > TODO_CONFIG.MAX_TAB_TITLE_LENGTH
                || rank.length > TODO_CONFIG.MAX_RANK_LENGTH
                || color.length > TODO_CONFIG.MAX_COLOR_LENGTH
                || icon.length > TODO_CONFIG.MAX_ICON_LENGTH
                || (linkedProfileId && linkedProfileId.length > TODO_CONFIG.MAX_LINKED_PROFILE_LENGTH)
            ) {
                return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.PAYLOAD_TOO_LARGE } };
            }
        }

        const existing = await todoTabRep.selectTab(uid, id, tx);
        if (isStaleByLww(existing, clientTimestamp, clientVersion)) {
            return { applied: false, stale: true };
        }

        const isNewOrRevived = !isDeleted && (!existing || Boolean(existing.isDeleted));
        if (isNewOrRevived) {
            if (quotaState.activeTabCount === undefined) {
                quotaState.activeTabCount = await todoTabRep.countActiveTabs(uid, tx);
            }
            if (quotaState.activeTabCount >= TODO_CONFIG.MAX_TABS_PER_USER) {
                return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.QUOTA_EXCEEDED } };
            }
        }

        await todoTabRep.upsertTab({
            id,
            uid,
            title,
            color,
            icon,
            rank,
            linkedProfileId,
            isArchived: isDeleted ? 0 : isArchived,
            clientVersion,
            clientTimestamp,
            isDeleted,
            createTime: createTime.iso
        }, tx);

        if (isNewOrRevived && quotaState.activeTabCount !== undefined) {
            quotaState.activeTabCount++;
        } else if (isDeleted && existing && !existing.isDeleted && quotaState.activeTabCount !== undefined) {
            quotaState.activeTabCount = Math.max(0, quotaState.activeTabCount - 1);
        }

        const normalizedPayload = isDeleted
            ? JSON.stringify({ client_version: clientVersion })
            : JSON.stringify({
                title,
                color,
                icon,
                rank,
                linked_profile_id: linkedProfileId,
                is_archived: isArchived,
                client_version: clientVersion,
                create_time: createTime.ms
            });

        await syncChangelogRep.insertChangelog({
            uid,
            deviceId,
            entityType: SYNC_ENTITY_TYPE.TODO_TAB,
            scopeType: 'user',
            scopeId: String(uid),
            name: id,
            value: normalizedPayload,
            isDeleted,
            clientTimestamp
        }, tx);

        return { applied: true };
    }

    if (entityType === SYNC_ENTITY_TYPE.TODO_ITEM) {
        if (!isDeleted && !payload) {
            return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.INVALID_PAYLOAD } };
        }

        const tabId = payload?.tab_id ?? payload?.tabId ?? '';
        const tabIdStr = typeof tabId === 'string' ? tabId.trim() : '';
        const title = payload?.title !== undefined && payload?.title !== null ? String(payload.title) : '';
        const note = payload?.note !== undefined && payload?.note !== null ? String(payload.note) : '';
        const rank = payload?.rank !== undefined && payload?.rank !== null ? String(payload.rank) : '';
        const rawDone = payload?.is_done ?? payload?.isDone ?? 0;
        const isDone = Number(rawDone);
        const rawPriority = payload?.priority ?? 0;
        const priority = Number(rawPriority);
        const rawDoneTime = payload?.done_time ?? payload?.doneTime ?? null;
        const doneTime = rawDoneTime !== null && rawDoneTime !== undefined && rawDoneTime !== ''
            ? Number(rawDoneTime)
            : null;
        const clientVersion = Number(payload?.client_version ?? payload?.clientVersion ?? change.clientVersion ?? 1) || 1;
        const createTime = normalizeCreateTime(payload?.create_time ?? payload?.created_at ?? payload?.createTime);

        if (!isDeleted) {
            if (
                !tabIdStr
                || !UUID_REGEX.test(tabIdStr)
                || !title.trim()
                || !rank.trim()
                || ![0, 1].includes(isDone)
                || ![0, 1, 2].includes(priority)
                || (doneTime !== null && !Number.isFinite(doneTime))
            ) {
                return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.INVALID_PAYLOAD } };
            }
            if (
                title.length > TODO_CONFIG.MAX_ITEM_TITLE_LENGTH
                || note.length > TODO_CONFIG.MAX_ITEM_NOTE_LENGTH
                || rank.length > TODO_CONFIG.MAX_RANK_LENGTH
            ) {
                return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.PAYLOAD_TOO_LARGE } };
            }
        }

        const existing = await todoItemRep.selectItem(uid, id, tx);
        if (isStaleByLww(existing, clientTimestamp, clientVersion)) {
            return { applied: false, stale: true };
        }

        const isNewOrRevived = !isDeleted && (!existing || Boolean(existing.isDeleted));
        if (isNewOrRevived) {
            if (quotaState.activeItemCount === undefined) {
                quotaState.activeItemCount = await todoItemRep.countActiveItems(uid, tx);
            }
            if (quotaState.activeItemCount >= TODO_CONFIG.MAX_ITEMS_PER_USER) {
                return { applied: false, rejected: { id, reason: TODO_ERROR_CODE.QUOTA_EXCEEDED } };
            }
        }

        await todoItemRep.upsertItem({
            id,
            uid,
            tabId: tabIdStr,
            title,
            note,
            isDone: isDeleted ? 0 : isDone,
            priority: isDeleted ? 0 : priority,
            rank,
            doneTime: isDeleted ? null : doneTime,
            clientVersion,
            clientTimestamp,
            isDeleted,
            createTime: createTime.iso
        }, tx);

        if (isNewOrRevived && quotaState.activeItemCount !== undefined) {
            quotaState.activeItemCount++;
        } else if (isDeleted && existing && !existing.isDeleted && quotaState.activeItemCount !== undefined) {
            quotaState.activeItemCount = Math.max(0, quotaState.activeItemCount - 1);
        }

        const normalizedPayload = isDeleted
            ? JSON.stringify({ client_version: clientVersion })
            : JSON.stringify({
                tab_id: tabIdStr,
                title,
                note,
                is_done: isDone,
                priority,
                rank,
                done_time: doneTime,
                client_version: clientVersion,
                create_time: createTime.ms
            });

        await syncChangelogRep.insertChangelog({
            uid,
            deviceId,
            entityType: SYNC_ENTITY_TYPE.TODO_ITEM,
            scopeType: 'user',
            scopeId: String(uid),
            name: id,
            value: normalizedPayload,
            isDeleted,
            clientTimestamp
        }, tx);

        return { applied: true };
    }

    return { applied: false, rejected: { id: id || 'unknown', reason: TODO_ERROR_CODE.ENTITY_FORBIDDEN } };
};

/**
 * 全量基线快照拉取 (Keyset 分页，供首次登录或游标过期自愈)
 * @param {number} uid
 * @param {{ limit?: number, item_cursor?: string, itemCursor?: string, include_tabs?: boolean, includeTabs?: boolean }} [params={}]
 */
export const getTodoSnapshot = async (uid, params = {}) => {
    const validLimit = Math.min(
        Math.max(1, Number(params.limit) || TODO_CONFIG.DEFAULT_PAGE_SIZE),
        TODO_CONFIG.MAX_PAGE_SIZE
    );
    const itemCursor = params.item_cursor || params.itemCursor || null;
    const includeTabs = !itemCursor && params.include_tabs !== false && params.includeTabs !== false;

    const serverCursor = await syncChangelogRep.selectLatestCursor(uid);

    let tabs;
    if (includeTabs) {
        const tabsRes = await todoTabRep.selectActiveTabs(uid);
        tabs = (tabsRes?.data || []).map((row) => ({
            id: row.id,
            title: row.title,
            color: row.color,
            icon: row.icon,
            rank: row.rank,
            linked_profile_id: row.linkedProfileId ?? null,
            is_archived: Number(row.isArchived),
            client_version: Number(row.clientVersion),
            client_timestamp: Number(row.clientTimestamp),
            update_time: row.updateTime,
            create_time: row.createTime
        }));
    }

    const itemsRes = await todoItemRep.selectActiveItemsKeyset(uid, itemCursor, validLimit + 1);
    const rawItems = itemsRes?.data || [];
    const hasMore = rawItems.length > validLimit;
    const pageItems = hasMore ? rawItems.slice(0, validLimit) : rawItems;
    const nextItemCursor = hasMore && pageItems.length > 0 ? pageItems[pageItems.length - 1].id : null;

    const items = pageItems.map((row) => ({
        id: row.id,
        tab_id: row.tabId,
        title: row.title,
        note: row.note,
        is_done: Number(row.isDone),
        priority: Number(row.priority),
        rank: row.rank,
        done_time: row.doneTime !== null && row.doneTime !== undefined ? Number(row.doneTime) : null,
        client_version: Number(row.clientVersion),
        client_timestamp: Number(row.clientTimestamp),
        update_time: row.updateTime,
        create_time: row.createTime
    }));

    return {
        server_cursor: serverCursor,
        ...(includeTabs ? { tabs } : {}),
        items,
        next_item_cursor: nextItemCursor,
        has_more: hasMore
    };
};

/**
 * 访客转正 / 批量导入（单批 tabs + items ≤ 200，原子事务双写快照与 changelog）
 * @param {number} uid
 * @param {string} deviceId
 * @param {{ tabs?: Array<object>, items?: Array<object> }} [body={}]
 * @param {{ touchMeta?: { clientId?: string|null, loginIp?: string|null } }} [options={}]
 */
export const importTodoBatch = async (uid, deviceId, body = {}, options = {}) => {
    __isBlank(deviceId) && __throwMessage('Device id is required.', -1, 400);

    await assertDeviceAuthorized(uid, deviceId);

    const tabs = Array.isArray(body.tabs) ? body.tabs : [];
    const items = Array.isArray(body.items) ? body.items : [];
    const totalCount = tabs.length + items.length;

    if (totalCount > TODO_CONFIG.MAX_IMPORT_BATCH_SIZE) {
        __throwMessage(`Import batch exceeds limit (${TODO_CONFIG.MAX_IMPORT_BATCH_SIZE}).`, -1, 400);
    }

    if (totalCount === 0) {
        const latestCursor = await syncChangelogRep.selectLatestCursor(uid);
        return {
            success: true,
            latest_cursor: latestCursor,
            applied_tabs: 0,
            applied_items: 0,
            rejected: []
        };
    }

    return __sqliteDB.getTransactionDB(async (tx) => {
        let appliedTabs = 0;
        let appliedItems = 0;
        const rejected = [];
        const quotaState = {};

        for (const tab of tabs) {
            const res = await applyTodoChangeInTx(uid, deviceId, {
                entityType: SYNC_ENTITY_TYPE.TODO_TAB,
                id: tab?.id || tab?.name,
                value: tab,
                isDeleted: tab?.is_deleted ?? tab?.isDeleted ?? 0,
                clientTimestamp: Number(tab?.client_timestamp ?? tab?.clientTimestamp) || Date.now(),
                clientVersion: Number(tab?.client_version ?? tab?.clientVersion) || 1
            }, quotaState, tx);

            if (res.rejected) {
                rejected.push(res.rejected);
            } else if (res.applied) {
                appliedTabs++;
            }
        }

        for (const item of items) {
            const res = await applyTodoChangeInTx(uid, deviceId, {
                entityType: SYNC_ENTITY_TYPE.TODO_ITEM,
                id: item?.id || item?.name,
                value: item,
                isDeleted: item?.is_deleted ?? item?.isDeleted ?? 0,
                clientTimestamp: Number(item?.client_timestamp ?? item?.clientTimestamp) || Date.now(),
                clientVersion: Number(item?.client_version ?? item?.clientVersion) || 1
            }, quotaState, tx);

            if (res.rejected) {
                rejected.push(res.rejected);
            } else if (res.applied) {
                appliedItems++;
            }
        }

        const latestCursor = await syncChangelogRep.selectLatestCursor(uid, tx);

        return {
            success: true,
            latest_cursor: latestCursor,
            applied_tabs: appliedTabs,
            applied_items: appliedItems,
            rejected
        };
    }, null, dbName).then(async (result) => {
        await touchDeviceActiveTime(uid, deviceId, options?.touchMeta || {});
        return result;
    });
};

export default {
    applyTodoChangeInTx,
    getTodoSnapshot,
    importTodoBatch
};
