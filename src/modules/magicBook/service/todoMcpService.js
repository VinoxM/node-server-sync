import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import todoTabRep from '../repository/todoTabRep.js';
import todoItemRep from '../repository/todoItemRep.js';
import syncChangelogRep from '../repository/syncChangelogRep.js';
import { SYNC_ENTITY_TYPE, TODO_CONFIG } from '../constants/magicBookConst.js';
import { API_TOKEN_SCOPES } from '../../account/constants/apiTokenConst.js';
import { compareRank, firstRank, rankAfter } from '../utils/todoRankUtil.js';

const dbName = 'magic_book';
const DEFAULT_TAB_COLORS = Object.freeze([
    '#38bdf8',
    '#818cf8',
    '#34d399',
    '#fbbf24',
    '#f472b6',
    '#fb7185',
    '#a78bfa',
    '#2dd4bf'
]);
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{3,8}$/;
const DEFAULT_INBOX_NAMES = new Set(['收集箱', 'inbox']);

function normalizeColor(rawColor, index = 0) {
    if (typeof rawColor === 'string' && HEX_COLOR_REGEX.test(rawColor.trim())) {
        return rawColor.trim();
    }
    return DEFAULT_TAB_COLORS[index % DEFAULT_TAB_COLORS.length];
}

function buildTabChangelogValue(tab) {
    return JSON.stringify({
        title: tab.title,
        color: tab.color,
        icon: tab.icon,
        rank: tab.rank,
        linked_profile_id: tab.linkedProfileId ?? null,
        is_archived: tab.isArchived ? 1 : 0,
        client_version: tab.clientVersion,
        create_time: tab.createTimeMs
    });
}

function buildItemChangelogValue(item) {
    return JSON.stringify({
        tab_id: item.tabId,
        title: item.title,
        note: item.note,
        is_done: item.isDone ? 1 : 0,
        priority: item.priority,
        rank: item.rank,
        done_time: item.doneTime ?? null,
        client_version: item.clientVersion,
        create_time: item.createTimeMs
    });
}

function formatTabSummary(row, undoneCount = 0, totalCount = 0) {
    return {
        id: row.id,
        title: row.title,
        color: row.color || DEFAULT_TAB_COLORS[0],
        rank: row.rank,
        is_archived: Number(row.isArchived) ? 1 : 0,
        undone_count: undoneCount,
        total_count: totalCount,
        update_time: row.updateTime
    };
}

function formatItemDetail(row, tabTitle = '') {
    return {
        id: row.id,
        tab_id: row.tabId,
        tab_title: tabTitle,
        title: row.title,
        note: row.note || '',
        is_done: Number(row.isDone) ? 1 : 0,
        priority: Number(row.priority) || 0,
        rank: row.rank,
        done_time: row.doneTime !== null && row.doneTime !== undefined ? Number(row.doneTime) : null,
        update_time: row.updateTime,
        create_time: row.createTime
    };
}

/**
 * 内部辅助：在事务中创建页签并追加 sync_changelog
 */
async function createTabInTx(uid, deviceId, existingTabs, { title, color }, tx) {
    const cleanTitle = String(title ?? '').trim();
    if (!cleanTitle) {
        __throwMessage('页签标题不能为空。', -1, 400);
    }
    if (cleanTitle.length > TODO_CONFIG.MAX_TAB_TITLE_LENGTH) {
        __throwMessage(`页签标题不能超过 ${TODO_CONFIG.MAX_TAB_TITLE_LENGTH} 个字符。`, -1, 400);
    }
    if (existingTabs.length >= TODO_CONFIG.MAX_TABS_PER_USER) {
        __throwMessage(`已达到页签上限（最多 ${TODO_CONFIG.MAX_TABS_PER_USER} 个）。`, -1, 400);
    }

    const sorted = [...existingTabs].sort((a, b) => compareRank(a.rank, b.rank));
    const lastTab = sorted[sorted.length - 1];
    const nextRank = lastTab ? rankAfter(lastTab.rank) : firstRank();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const tab = {
        id: crypto.randomUUID(),
        uid,
        title: cleanTitle,
        color: normalizeColor(color, existingTabs.length),
        icon: 'inbox',
        rank: nextRank,
        linkedProfileId: null,
        isArchived: 0,
        clientVersion: 1,
        clientTimestamp: nowMs,
        isDeleted: 0,
        createTime: nowIso,
        createTimeMs: nowMs,
        updateTime: nowIso
    };

    await todoTabRep.upsertTab(tab, tx);
    await syncChangelogRep.insertChangelog({
        uid,
        deviceId,
        entityType: SYNC_ENTITY_TYPE.TODO_TAB,
        scopeType: 'user',
        scopeId: String(uid),
        name: tab.id,
        value: buildTabChangelogValue(tab),
        isDeleted: 0,
        clientTimestamp: nowMs
    }, tx);

    return tab;
}

/**
 * 在已有页签列表中按 ID 或名称解析目标页签
 */
function findMatchingTab(tabs, { tabId, tabName, allowArchived = false }) {
    const pool = allowArchived ? tabs : tabs.filter((t) => !Number(t.isArchived));
    if (tabId) {
        const byId = tabs.find((t) => t.id === tabId);
        if (!byId) {
            __throwMessage(`未找到 ID 为 ${tabId} 的页签。`, -1, 404);
        }
        if (!allowArchived && Number(byId.isArchived)) {
            __throwMessage(`页签「${byId.title}」已归档，请先恢复后再写入。`, -1, 400);
        }
        return byId;
    }

    if (tabName && String(tabName).trim()) {
        const needle = String(tabName).trim();
        const exact = pool.find((t) => String(t.title || '').trim() === needle);
        if (exact) return exact;

        const lowerNeedle = needle.toLowerCase();
        const ci = pool.find((t) => String(t.title || '').trim().toLowerCase() === lowerNeedle);
        if (ci) return ci;

        return null;
    }

    // 未指定页签时优先选「收集箱」/「Inbox」，否则取第一个未归档页签
    const inbox = pool.find((t) => DEFAULT_INBOX_NAMES.has(String(t.title || '').trim().toLowerCase()));
    return inbox || pool[0] || null;
}

/**
 * 1. 列出页签（含未完成数与总条数）
 */
export async function listTabsForMcp(uid, { includeArchived = false } = {}) {
    const [tabRes, itemRes] = await Promise.all([
        todoTabRep.selectActiveTabs(uid),
        todoItemRep.selectActiveItems(uid)
    ]);
    const allTabs = tabRes?.data || [];
    const allItems = itemRes?.data || [];

    const undoneMap = new Map();
    const totalMap = new Map();
    for (const item of allItems) {
        totalMap.set(item.tabId, (totalMap.get(item.tabId) || 0) + 1);
        if (!Number(item.isDone)) {
            undoneMap.set(item.tabId, (undoneMap.get(item.tabId) || 0) + 1);
        }
    }

    const filtered = includeArchived ? allTabs : allTabs.filter((t) => !Number(t.isArchived));
    return {
        tabs: filtered.map((t) => formatTabSummary(t, undoneMap.get(t.id) || 0, totalMap.get(t.id) || 0))
    };
}

/**
 * 2. 创建新页签（事务双写 todo_tabs + sync_changelog）
 */
export async function createTabForMcp(uid, deviceId, { title, color } = {}) {
    return __sqliteDB.getTransactionDB(async (tx) => {
        const tabRes = await todoTabRep.selectActiveTabs(uid, tx);
        const existingTabs = tabRes?.data || [];
        const created = await createTabInTx(uid, deviceId, existingTabs, { title, color }, tx);
        return {
            tab: formatTabSummary(created, 0, 0)
        };
    }, null, dbName);
}

/**
 * 3. 查询待办列表（支持页签名/ID、完成态、优先级、关键词过滤）
 */
export async function listTodosForMcp(uid, { tab, tabId, status = 'undone', priority, keyword, limit = 50 } = {}) {
    const tabRes = await todoTabRep.selectActiveTabs(uid);
    const allTabs = tabRes?.data || [];
    const tabTitleMap = new Map(allTabs.map((t) => [t.id, t.title]));

    let resolvedTabId = null;
    if (tabId || (tab && String(tab).trim())) {
        const matched = findMatchingTab(allTabs, { tabId, tabName: tab, allowArchived: true });
        if (!matched) {
            const available = allTabs.filter((t) => !Number(t.isArchived)).map((t) => t.title).join(', ');
            __throwMessage(`未找到名为「${tab}」的页签。当前可用页签：${available || '（暂无）'}`, -1, 404);
        }
        resolvedTabId = matched.id;
    }

    const filter = {};
    if (resolvedTabId) filter.tabId = resolvedTabId;
    if (status === 'undone') filter.isDone = 0;
    else if (status === 'done') filter.isDone = 1;
    if (priority === 0 || priority === 1 || priority === 2) filter.priority = priority;

    const itemRes = await todoItemRep.selectActiveItems(uid, filter);
    let rows = itemRes?.data || [];

    // 未显式指定页签时，默认排除已归档页签下的历史条目
    if (!resolvedTabId) {
        const archivedIds = new Set(allTabs.filter((t) => Number(t.isArchived)).map((t) => t.id));
        rows = rows.filter((r) => !archivedIds.has(r.tabId));
    }

    if (keyword && String(keyword).trim()) {
        const kw = String(keyword).trim().toLowerCase();
        rows = rows.filter((r) =>
            String(r.title || '').toLowerCase().includes(kw)
            || String(r.note || '').toLowerCase().includes(kw)
        );
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const total = rows.length;
    const sliced = rows.slice(0, safeLimit);

    return {
        total,
        returned: sliced.length,
        items: sliced.map((r) => formatItemDetail(r, tabTitleMap.get(r.tabId) || ''))
    };
}

/**
 * 4. 创建待办事项（按页签名自动定位/建页签，单事务双写 todo_items + sync_changelog）
 */
export async function createTodoForMcp(uid, deviceId, {
    title,
    tab,
    tabId,
    note = '',
    priority = 0,
    createTabIfMissing = false
} = {}) {
    const cleanTitle = String(title ?? '').trim();
    if (!cleanTitle) {
        __throwMessage('待办标题不能为空。', -1, 400);
    }
    if (cleanTitle.length > TODO_CONFIG.MAX_ITEM_TITLE_LENGTH) {
        __throwMessage(`待办标题不能超过 ${TODO_CONFIG.MAX_ITEM_TITLE_LENGTH} 个字符。`, -1, 400);
    }
    const cleanNote = String(note ?? '');
    if (cleanNote.length > TODO_CONFIG.MAX_ITEM_NOTE_LENGTH) {
        __throwMessage(`待办备注不能超过 ${TODO_CONFIG.MAX_ITEM_NOTE_LENGTH} 个字符。`, -1, 400);
    }
    const safePriority = [0, 1, 2].includes(Number(priority)) ? Number(priority) : 0;

    return __sqliteDB.getTransactionDB(async (tx) => {
        const activeCount = await todoItemRep.countActiveItems(uid, tx);
        if (activeCount >= TODO_CONFIG.MAX_ITEMS_PER_USER) {
            __throwMessage(`已达到待办数量上限（最多 ${TODO_CONFIG.MAX_ITEMS_PER_USER} 条）。`, -1, 400);
        }

        const tabRes = await todoTabRep.selectActiveTabs(uid, tx);
        const existingTabs = tabRes?.data || [];
        let targetTab = findMatchingTab(existingTabs, { tabId, tabName: tab, allowArchived: false });
        let tabCreated = false;

        if (!targetTab) {
            if (tab && String(tab).trim()) {
                if (!createTabIfMissing) {
                    const available = existingTabs.filter((t) => !Number(t.isArchived)).map((t) => t.title).join(', ');
                    __throwMessage(
                        `未找到名为「${String(tab).trim()}」的活跃页签（可用页签：${available || '暂无'}）。如需自动创建该页签，请传 create_tab_if_missing: true。`,
                        -1,
                        404
                    );
                }
                targetTab = await createTabInTx(uid, deviceId, existingTabs, { title: String(tab).trim() }, tx);
                tabCreated = true;
            } else {
                targetTab = await createTabInTx(uid, deviceId, existingTabs, { title: '收集箱' }, tx);
                tabCreated = true;
            }
        }

        const tabItemsRes = await todoItemRep.selectActiveItems(uid, { tabId: targetTab.id, isDone: 0 }, tx);
        const tabUndone = (tabItemsRes?.data || []).sort((a, b) => compareRank(a.rank, b.rank));
        const lastItem = tabUndone[tabUndone.length - 1];
        const nextRank = lastItem ? rankAfter(lastItem.rank) : firstRank();

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const item = {
            id: crypto.randomUUID(),
            uid,
            tabId: targetTab.id,
            title: cleanTitle,
            note: cleanNote,
            isDone: 0,
            priority: safePriority,
            rank: nextRank,
            doneTime: null,
            clientVersion: 1,
            clientTimestamp: nowMs,
            isDeleted: 0,
            createTime: nowIso,
            createTimeMs: nowMs,
            updateTime: nowIso
        };

        await todoItemRep.upsertItem(item, tx);
        await syncChangelogRep.insertChangelog({
            uid,
            deviceId,
            entityType: SYNC_ENTITY_TYPE.TODO_ITEM,
            scopeType: 'user',
            scopeId: String(uid),
            name: item.id,
            value: buildItemChangelogValue(item),
            isDeleted: 0,
            clientTimestamp: nowMs
        }, tx);

        return {
            tab_created: tabCreated,
            item: formatItemDetail(item, targetTab.title)
        };
    }, null, dbName);
}

/**
 * 5. 更新待办事项（支持追加备注 append_note、移动页签、切换完成态与优先级）
 */
export async function updateTodoForMcp(uid, deviceId, {
    id,
    title,
    note,
    appendNote,
    priority,
    isDone,
    tab,
    tabId
} = {}) {
    if (__isBlank(id)) {
        __throwMessage('待办 ID 不能为空。', -1, 400);
    }

    return __sqliteDB.getTransactionDB(async (tx) => {
        const existing = await todoItemRep.selectItem(uid, id, tx);
        if (!existing || Number(existing.isDeleted)) {
            __throwMessage('待办事项不存在或已被删除。', -1, 404);
        }

        const tabRes = await todoTabRep.selectActiveTabs(uid, tx);
        const allTabs = tabRes?.data || [];
        let targetTabId = existing.tabId;
        let targetTabTitle = allTabs.find((t) => t.id === existing.tabId)?.title || '';
        let nextRank = existing.rank;

        if (tabId || (tab && String(tab).trim())) {
            const matched = findMatchingTab(allTabs, { tabId, tabName: tab, allowArchived: false });
            if (!matched) {
                __throwMessage(`未找到目标活跃页签「${tab || tabId}」。`, -1, 404);
            }
            if (matched.id !== existing.tabId) {
                targetTabId = matched.id;
                targetTabTitle = matched.title;
                const destRes = await todoItemRep.selectActiveItems(uid, { tabId: matched.id, isDone: 0 }, tx);
                const destList = (destRes?.data || []).sort((a, b) => compareRank(a.rank, b.rank));
                const last = destList[destList.length - 1];
                nextRank = last ? rankAfter(last.rank) : firstRank();
            }
        }

        let nextTitle = existing.title;
        if (title !== undefined) {
            const clean = String(title).trim();
            if (!clean) __throwMessage('待办标题不能为空。', -1, 400);
            if (clean.length > TODO_CONFIG.MAX_ITEM_TITLE_LENGTH) {
                __throwMessage(`待办标题不能超过 ${TODO_CONFIG.MAX_ITEM_TITLE_LENGTH} 个字符。`, -1, 400);
            }
            nextTitle = clean;
        }

        let nextNote = existing.note || '';
        if (note !== undefined) {
            nextNote = String(note);
        } else if (appendNote !== undefined && String(appendNote).trim()) {
            nextNote = nextNote ? `${nextNote}\n${String(appendNote)}` : String(appendNote);
        }
        if (nextNote.length > TODO_CONFIG.MAX_ITEM_NOTE_LENGTH) {
            __throwMessage(`待办备注不能超过 ${TODO_CONFIG.MAX_ITEM_NOTE_LENGTH} 个字符。`, -1, 400);
        }

        const nextPriority = priority !== undefined
            ? ([0, 1, 2].includes(Number(priority)) ? Number(priority) : Number(existing.priority) || 0)
            : (Number(existing.priority) || 0);

        const prevDone = Number(existing.isDone) ? 1 : 0;
        const nextDone = isDone !== undefined ? (isDone ? 1 : 0) : prevDone;
        const nowMs = Math.max(Date.now(), (Number(existing.clientTimestamp) || 0) + 1);
        let nextDoneTime = existing.doneTime !== null && existing.doneTime !== undefined ? Number(existing.doneTime) : null;
        if (nextDone !== prevDone) {
            nextDoneTime = nextDone === 1 ? nowMs : null;
        }

        const createTimeMs = Date.parse(existing.createTime) || nowMs;
        const updated = {
            id: existing.id,
            uid,
            tabId: targetTabId,
            title: nextTitle,
            note: nextNote,
            isDone: nextDone,
            priority: nextPriority,
            rank: nextRank,
            doneTime: nextDoneTime,
            clientVersion: (Number(existing.clientVersion) || 1) + 1,
            clientTimestamp: nowMs,
            isDeleted: 0,
            createTime: existing.createTime,
            createTimeMs,
            updateTime: new Date(nowMs).toISOString()
        };

        await todoItemRep.upsertItem(updated, tx);
        await syncChangelogRep.insertChangelog({
            uid,
            deviceId,
            entityType: SYNC_ENTITY_TYPE.TODO_ITEM,
            scopeType: 'user',
            scopeId: String(uid),
            name: updated.id,
            value: buildItemChangelogValue(updated),
            isDeleted: 0,
            clientTimestamp: nowMs
        }, tx);

        return {
            item: formatItemDetail(updated, targetTabTitle)
        };
    }, null, dbName);
}

/**
 * 6. 软删除待办事项（墓碑标记 + sync_changelog）
 */
export async function deleteTodoForMcp(uid, deviceId, { id } = {}) {
    if (__isBlank(id)) {
        __throwMessage('待办 ID 不能为空。', -1, 400);
    }

    return __sqliteDB.getTransactionDB(async (tx) => {
        const existing = await todoItemRep.selectItem(uid, id, tx);
        if (!existing || Number(existing.isDeleted)) {
            __throwMessage('待办事项不存在或已被删除。', -1, 404);
        }

        const nowMs = Math.max(Date.now(), (Number(existing.clientTimestamp) || 0) + 1);
        const deleted = {
            id: existing.id,
            uid,
            tabId: existing.tabId,
            title: existing.title,
            note: existing.note || '',
            isDone: Number(existing.isDone) ? 1 : 0,
            priority: Number(existing.priority) || 0,
            rank: existing.rank,
            doneTime: existing.doneTime,
            clientVersion: (Number(existing.clientVersion) || 1) + 1,
            clientTimestamp: nowMs,
            isDeleted: 1,
            createTime: existing.createTime
        };

        await todoItemRep.upsertItem(deleted, tx);
        await syncChangelogRep.insertChangelog({
            uid,
            deviceId,
            entityType: SYNC_ENTITY_TYPE.TODO_ITEM,
            scopeType: 'user',
            scopeId: String(uid),
            name: deleted.id,
            value: null,
            isDeleted: 1,
            clientTimestamp: nowMs
        }, tx);

        return {
            deleted: true,
            id: deleted.id
        };
    }, null, dbName);
}

/**
 * 构造绑定特定用户与权限范围的无状态 McpServer 实例
 * @param {{ uid: number, tokenPrefix: string, scopes: string[] }} authContext
 */
export function createTodoMcpServer(authContext) {
    const { uid, tokenPrefix, scopes = [] } = authContext;
    const deviceId = `mcp:${tokenPrefix || 'agent'}`;
    const scopeSet = new Set(scopes);

    const server = new McpServer({
        name: 'magic-book-todo',
        version: '1.0.0'
    });

    const wrapHandler = (requiredScope, fn) => async (args) => {
        if (!scopeSet.has(requiredScope)) {
            return {
                isError: true,
                content: [{
                    type: 'text',
                    text: `Permission denied: current API token lacks required scope '${requiredScope}'.`
                }]
            };
        }
        try {
            const data = await fn(args || {});
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify(data, null, 2)
                }]
            };
        } catch (err) {
            if (err?.msg) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: String(err.msg) }]
                };
            }
            __log?.error?.('[TodoMCP] Unexpected tool error:', err);
            return {
                isError: true,
                content: [{ type: 'text', text: 'Internal server error while executing todo tool.' }]
            };
        }
    };

    server.registerTool(
        'list_tabs',
        {
            description: 'List Todo tabs (categories) for the authenticated Magic Book user, including undone and total item counts.',
            inputSchema: {
                include_archived: z.boolean().optional().describe('Include archived tabs (default false)')
            }
        },
        wrapHandler(API_TOKEN_SCOPES.TODO_READ, ({ include_archived }) =>
            listTabsForMcp(uid, { includeArchived: Boolean(include_archived) })
        )
    );

    server.registerTool(
        'create_tab',
        {
            description: 'Create a new Todo tab (category) synced across all Magic Book clients.',
            inputSchema: {
                title: z.string().min(1).max(TODO_CONFIG.MAX_TAB_TITLE_LENGTH).describe('Tab title, e.g. node-server'),
                color: z.string().optional().describe('Optional hex color, e.g. #38bdf8')
            }
        },
        wrapHandler(API_TOKEN_SCOPES.TODO_WRITE, ({ title, color }) =>
            createTabForMcp(uid, deviceId, { title, color })
        )
    );

    server.registerTool(
        'list_todos',
        {
            description: 'Query Todo items filtered by tab name/id, completion status, priority, or keyword.',
            inputSchema: {
                tab: z.string().optional().describe('Tab name (exact or case-insensitive match)'),
                tab_id: z.string().optional().describe('Exact tab UUID'),
                status: z.enum(['undone', 'done', 'all']).optional().describe('Completion filter (default undone)'),
                priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('0=normal, 1=important, 2=urgent'),
                keyword: z.string().optional().describe('Search keyword matching title or note'),
                limit: z.number().int().min(1).max(200).optional().describe('Max items returned (default 50)')
            }
        },
        wrapHandler(API_TOKEN_SCOPES.TODO_READ, ({ tab, tab_id, status, priority, keyword, limit }) =>
            listTodosForMcp(uid, { tab, tabId: tab_id, status, priority, keyword, limit })
        )
    );

    server.registerTool(
        'create_todo',
        {
            description: 'Create a new Todo item under a tab specified by name or UUID. Changes automatically sync to desktop, PWA, and VS Code.',
            inputSchema: {
                title: z.string().min(1).max(TODO_CONFIG.MAX_ITEM_TITLE_LENGTH).describe('Todo title'),
                tab: z.string().optional().describe('Target tab name, e.g. node-server (defaults to Inbox/first tab if omitted)'),
                tab_id: z.string().optional().describe('Target tab UUID'),
                note: z.string().max(TODO_CONFIG.MAX_ITEM_NOTE_LENGTH).optional().describe('Optional Markdown description/note (<= 4096 chars)'),
                priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('0=normal (default), 1=important, 2=urgent'),
                create_tab_if_missing: z.boolean().optional().describe('Automatically create the tab if named tab does not exist (default false)')
            }
        },
        wrapHandler(API_TOKEN_SCOPES.TODO_WRITE, ({ title, tab, tab_id, note, priority, create_tab_if_missing }) =>
            createTodoForMcp(uid, deviceId, {
                title,
                tab,
                tabId: tab_id,
                note,
                priority,
                createTabIfMissing: Boolean(create_tab_if_missing)
            })
        )
    );

    server.registerTool(
        'update_todo',
        {
            description: 'Update an existing Todo item (title, note, append_note, priority, completion state, or move to another tab).',
            inputSchema: {
                id: z.string().min(1).describe('Todo item UUID'),
                title: z.string().min(1).max(TODO_CONFIG.MAX_ITEM_TITLE_LENGTH).optional().describe('New title'),
                note: z.string().max(TODO_CONFIG.MAX_ITEM_NOTE_LENGTH).optional().describe('Replace entire note'),
                append_note: z.string().max(TODO_CONFIG.MAX_ITEM_NOTE_LENGTH).optional().describe('Append text to existing note'),
                priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('0=normal, 1=important, 2=urgent'),
                is_done: z.boolean().optional().describe('Mark completed (true) or incomplete (false)'),
                tab: z.string().optional().describe('Move to target tab by name'),
                tab_id: z.string().optional().describe('Move to target tab by UUID')
            }
        },
        wrapHandler(API_TOKEN_SCOPES.TODO_WRITE, ({ id, title, note, append_note, priority, is_done, tab, tab_id }) =>
            updateTodoForMcp(uid, deviceId, {
                id,
                title,
                note,
                appendNote: append_note,
                priority,
                isDone: is_done,
                tab,
                tabId: tab_id
            })
        )
    );

    server.registerTool(
        'delete_todo',
        {
            description: 'Soft-delete a Todo item by UUID (synced as tombstone across all devices).',
            inputSchema: {
                id: z.string().min(1).describe('Todo item UUID')
            }
        },
        wrapHandler(API_TOKEN_SCOPES.TODO_WRITE, ({ id }) =>
            deleteTodoForMcp(uid, deviceId, { id })
        )
    );

    return server;
}
