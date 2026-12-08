import path from 'node:path';

const SUPPORTED_EXTS = new Set(['.sql', '.js']);

/**
 * 解析单个迁移脚本相对路径的元数据
 * 支持：
 * - SQL: `{dbName}_{description}.sort_{N}.sql`
 * - JS:  `{scope}_{description}.sort_{N}.js`
 * @param {string} relativeFile - 相对于 executionPath 的文件路径
 * @param {string[]} [knownDbs=[]] - 已知 SQLite 库名列表
 * @returns {{
 *   valid: boolean,
 *   reason?: string,
 *   type?: 'sql' | 'js',
 *   fileName?: string,
 *   batchDir?: string,
 *   sort?: number,
 *   dbName?: string | null
 * }}
 */
export function parseMigrationEntry(relativeFile, knownDbs = []) {
    const ext = path.extname(relativeFile).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) {
        return { valid: false, reason: 'unsupported_ext' };
    }

    const normalized = String(relativeFile).replace(/\\/g, '/');
    const dir = path.posix.dirname(normalized);
    const batchDir = dir === '.' ? '' : dir;
    const basename = path.posix.basename(normalized);
    const stem = basename.slice(0, basename.length - ext.length);
    const sortSegment = stem.split('.').pop() || '';
    const match = /^sort_(\d+)$/.exec(sortSegment);
    if (!match) {
        return { valid: false, reason: 'invalid_sort_suffix' };
    }

    const sort = Number.parseInt(match[1], 10);
    if (ext === '.js') {
        return {
            valid: true,
            type: 'js',
            fileName: relativeFile,
            batchDir,
            sort,
            dbName: null
        };
    }

    // 优先按最长前缀匹配已知库名（如 magic_book 优先于 magic）
    const sortedDbs = [...knownDbs].sort((a, b) => b.length - a.length);
    const matchedDb = sortedDbs.find((d) => basename.startsWith(`${d}_`));
    const dbName = matchedDb || basename.split('_')[0];

    return {
        valid: true,
        type: 'sql',
        fileName: relativeFile,
        batchDir,
        sort,
        dbName
    };
}

/**
 * 按全局执行顺序稳定排序：(batchDir 升序 -> sort 升序 -> fileName 升序)
 * @template {{ batchDir: string, sort: number, fileName: string }} T
 * @param {T[]} entries
 * @returns {T[]}
 */
export function sortMigrationEntries(entries = []) {
    return [...entries].sort((a, b) => {
        if (a.batchDir !== b.batchDir) {
            return a.batchDir < b.batchDir ? -1 : 1;
        }
        if (a.sort !== b.sort) {
            return a.sort - b.sort;
        }
        return a.fileName < b.fileName ? -1 : (a.fileName > b.fileName ? 1 : 0);
    });
}

/**
 * 将已解析的迁移条目编排为严格保序的执行计划：
 * - 同 batchDir、同 dbName 的连续 `.sql` 脚本合并为一个原子事务与单次备份组；
 * - `.js` 脚本在其精确 `(batchDir, sort)` 槽位独立执行。
 * @param {Array<{ type: 'sql' | 'js', file: string, fileName: string, batchDir: string, sort: number, dbName: string | null }>} entries
 * @returns {Array<
 *   | { kind: 'sql-group', batchDir: string, dbName: string, scripts: Array<any> }
 *   | { kind: 'js-script', batchDir: string, script: any }
 * >}
 */
export function buildExecutionPlan(entries = []) {
    const sorted = sortMigrationEntries(entries);
    const plan = [];

    for (const entry of sorted) {
        if (entry.type === 'js') {
            plan.push({
                kind: 'js-script',
                batchDir: entry.batchDir,
                script: entry
            });
            continue;
        }

        const prev = plan[plan.length - 1];
        if (
            prev
            && prev.kind === 'sql-group'
            && prev.batchDir === entry.batchDir
            && prev.dbName === entry.dbName
        ) {
            prev.scripts.push(entry);
        } else {
            plan.push({
                kind: 'sql-group',
                batchDir: entry.batchDir,
                dbName: entry.dbName,
                scripts: [entry]
            });
        }
    }

    return plan;
}
