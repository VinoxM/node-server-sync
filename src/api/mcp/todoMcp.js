import { z } from 'zod';
import { defineMcpModule } from '#utils/defineUtil.js';
import { API_TOKEN_SCOPES } from '#modules/account/constants/apiTokenConst.js';
import { TODO_CONFIG } from '#modules/magicBook/constants/magicBookConst.js';
import {
    createTabForMcp,
    createTodoForMcp,
    deleteTodoForMcp,
    listTabsForMcp,
    listTodosForMcp,
    updateTodoForMcp
} from '#modules/magicBook/service/todoMcpService.js';

/**
 * Magic Book Todo 远程 MCP 模块声明
 * - 独立端点：`/mcp/todo`（保持精简工具名，默认全量展示工具并在运行期强校验 Scope）
 * - 聚合网关：`/mcp`（自动挂载为 `todo_list_tabs`、`todo_create_todo` 等，按 Token Scopes 动态可见）
 */
export default defineMcpModule({
    name: 'magic-book-todo',
    endpoint: 'todo',
    namespace: 'todo',
    version: '1.0.0',
    realm: 'magic-book-todo',
    description: 'Magic Book Todo tabs and items management with automatic cross-device sync.',
    includeInGateway: true,
    gatewayPrefix: true,
    hideUnauthorized: false,
    auth: {
        strategies: ['pat']
    },
    tools: [
        {
            name: 'list_tabs',
            description: 'List Todo tabs (categories) for the authenticated Magic Book user, including undone and total item counts.',
            scopes: [API_TOKEN_SCOPES.TODO_READ],
            inputSchema: {
                include_archived: z.boolean().optional().describe('Include archived tabs (default false)')
            },
            handler: ({ include_archived }, ctx) =>
                listTabsForMcp(ctx.uid, { includeArchived: Boolean(include_archived) })
        },
        {
            name: 'create_tab',
            description: 'Create a new Todo tab (category) synced across all Magic Book clients.',
            scopes: [API_TOKEN_SCOPES.TODO_WRITE],
            inputSchema: {
                title: z.string().min(1).max(TODO_CONFIG.MAX_TAB_TITLE_LENGTH).describe('Tab title, e.g. node-server'),
                color: z.string().optional().describe('Optional hex color, e.g. #38bdf8')
            },
            handler: ({ title, color }, ctx) =>
                createTabForMcp(ctx.uid, ctx.deviceId, { title, color })
        },
        {
            name: 'list_todos',
            description: 'Query Todo items filtered by tab name/id, completion status, priority, or keyword.',
            scopes: [API_TOKEN_SCOPES.TODO_READ],
            inputSchema: {
                tab: z.string().optional().describe('Tab name (exact or case-insensitive match)'),
                tab_id: z.string().optional().describe('Exact tab UUID'),
                status: z.enum(['undone', 'done', 'all']).optional().describe('Completion filter (default undone)'),
                priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('0=normal, 1=important, 2=urgent'),
                keyword: z.string().optional().describe('Search keyword matching title or note'),
                limit: z.number().int().min(1).max(200).optional().describe('Max items returned (default 50)')
            },
            handler: ({ tab, tab_id, status, priority, keyword, limit }, ctx) =>
                listTodosForMcp(ctx.uid, { tab, tabId: tab_id, status, priority, keyword, limit })
        },
        {
            name: 'create_todo',
            description: 'Create a new Todo item under a tab specified by name or UUID. Changes automatically sync to desktop, PWA, and VS Code.',
            scopes: [API_TOKEN_SCOPES.TODO_WRITE],
            inputSchema: {
                title: z.string().min(1).max(TODO_CONFIG.MAX_ITEM_TITLE_LENGTH).describe('Todo title'),
                tab: z.string().optional().describe('Target tab name, e.g. node-server (defaults to Inbox/first tab if omitted)'),
                tab_id: z.string().optional().describe('Target tab UUID'),
                note: z.string().max(TODO_CONFIG.MAX_ITEM_NOTE_LENGTH).optional().describe('Optional Markdown description/note (<= 4096 chars)'),
                priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('0=normal (default), 1=important, 2=urgent'),
                create_tab_if_missing: z.boolean().optional().describe('Automatically create the tab if named tab does not exist (default false)')
            },
            handler: ({ title, tab, tab_id, note, priority, create_tab_if_missing }, ctx) =>
                createTodoForMcp(ctx.uid, ctx.deviceId, {
                    title,
                    tab,
                    tabId: tab_id,
                    note,
                    priority,
                    createTabIfMissing: Boolean(create_tab_if_missing)
                })
        },
        {
            name: 'update_todo',
            description: 'Update an existing Todo item (title, note, append_note, priority, completion state, or move to another tab).',
            scopes: [API_TOKEN_SCOPES.TODO_WRITE],
            inputSchema: {
                id: z.string().min(1).describe('Todo item UUID'),
                title: z.string().min(1).max(TODO_CONFIG.MAX_ITEM_TITLE_LENGTH).optional().describe('New title'),
                note: z.string().max(TODO_CONFIG.MAX_ITEM_NOTE_LENGTH).optional().describe('Replace entire note'),
                append_note: z.string().max(TODO_CONFIG.MAX_ITEM_NOTE_LENGTH).optional().describe('Append text to existing note'),
                priority: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('0=normal, 1=important, 2=urgent'),
                is_done: z.boolean().optional().describe('Mark completed (true) or incomplete (false)'),
                tab: z.string().optional().describe('Move to target tab by name'),
                tab_id: z.string().optional().describe('Move to target tab by UUID')
            },
            handler: ({ id, title, note, append_note, priority, is_done, tab, tab_id }, ctx) =>
                updateTodoForMcp(ctx.uid, ctx.deviceId, {
                    id,
                    title,
                    note,
                    appendNote: append_note,
                    priority,
                    isDone: is_done,
                    tab,
                    tabId: tab_id
                })
        },
        {
            name: 'delete_todo',
            description: 'Soft-delete a Todo item by UUID (synced as tombstone across all devices).',
            scopes: [API_TOKEN_SCOPES.TODO_WRITE],
            inputSchema: {
                id: z.string().min(1).describe('Todo item UUID')
            },
            handler: ({ id }, ctx) =>
                deleteTodoForMcp(ctx.uid, ctx.deviceId, { id })
        }
    ]
});
