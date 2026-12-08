import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import migrationsRep, { dbName as migrationsDbName } from './migrationsRep.js';
import { buildExecutionPlan, parseMigrationEntry } from './migrationPlanner.js';

/**
 * 扫描并解析待执行的迁移脚本执行计划（同时支持 `.sql` 与 `.js`）
 * 按 `(batchDir, sort)` 全局保序编排，并过滤掉已经成功执行过的历史脚本
 * @returns {Promise<ReturnType<typeof buildExecutionPlan>>}
 */
async function lookupExecutionPlan() {
    const entries = [];
    const executionPath = __env.get('sqlite.executionPath');
    if (__isNotBlank(executionPath)) {
        const folder = __join(executionPath);
        const files = fs.existsSync(folder) ? fs.readdirSync(folder, { recursive: true }) : [];
        const knownDbs = Object.keys(__env.get('sqlite.db', {}));

        for (const file of files) {
            const fullPath = path.join(folder, file);
            if (!fs.lstatSync(fullPath).isFile()) continue;

            const parsed = parseMigrationEntry(file, knownDbs);
            if (!parsed.valid) {
                if (parsed.reason === 'invalid_sort_suffix') {
                    __log.warn(`[Migrations] The migration script file ${file} is invalid. Please use {scope}_xxxx.sort_N.{sql|js} instead.`);
                }
                continue;
            }

            const exists = await migrationsRep.selectExists(file).then(res => Boolean(res?.exists));
            if (!exists) {
                entries.push({ ...parsed, file: fullPath });
            }
        }
    } else {
        __log.warn(`[Migrations] sqlite.executionPath is empty, skipped.`);
    }

    return buildExecutionPlan(entries);
}

/**
 * 在执行迁移前对指定数据库进行快照物理备份
 * @param {string} dbName - 数据库名称
 * @returns {{ dbName: string, fileName: string, file: string, sourceFile: string } | null} 备份文件元数据（库文件尚不存在时返回 null）
 */
function backupDatabase(dbName) {
    const dbPath = __join(__env.get('sqlite.dbPath'));
    const dbFile = `${dbName}.db`;
    const sourceFile = path.join(dbPath, dbFile);
    if (!fs.existsSync(sourceFile)) {
        return null;
    }
    const backupPath = path.join(dbPath, 'backup');
    if (!fs.existsSync(backupPath)) {
        fs.mkdirSync(backupPath, { recursive: true });
    }
    const backupDbName = `${dbFile}.bak_${Date.now()}`;
    const backupFile = path.join(backupPath, backupDbName);
    fs.copyFileSync(sourceFile, backupFile);
    return { dbName, fileName: backupDbName, file: backupFile, sourceFile };
}

/**
 * 迁移成功后删除临时备份文件
 * @param {string} file - 备份文件完整路径
 */
function removeBackupDatabase(file) {
    try {
        file && fs.unlinkSync(file);
    } catch (ignored) {
    }
}

/**
 * 迁移失败时从备份恢复原始数据库文件（回滚）
 * @param {string} file - 备份文件完整路径
 * @param {string} sourceFile - 原数据库目标文件完整路径
 */
function restoreBackupDatabase(file, sourceFile) {
    try {
        fs.existsSync(sourceFile) && fs.unlinkSync(sourceFile);
        fs.renameSync(file, sourceFile);
    } catch (ex) {
        __log.error(`[Migrations] Restore backup database failed, exit the progress.`, ex);
        process.exit(1);
    }
}

/**
 * 执行同批同库的一组 `.sql` 迁移脚本（物理备份 + 事务 + 失败回滚）
 * @param {{ dbName: string, scripts: Array<{ file: string, fileName: string }> }} step
 * @returns {Promise<boolean>} 是否全部成功
 */
async function executeSqlGroup(step) {
    const { dbName, scripts } = step;
    if (!scripts || scripts.length === 0) return true;

    await __sqliteDB.close(dbName);
    const backup = backupDatabase(dbName);
    await __sqliteDB.reconnect(dbName);
    __log.info(`[Migrations] Ready to execute database ${dbName} sql scripts, backup database: ${backup?.file || 'none'}.`);

    const executionResult = [];
    let anyFailed = false;
    const anyFailedReason = [];

    await __sqliteDB.getTransactionDB(async db => {
        for (const { file, fileName } of scripts) {
            let failedReason = null;
            let sqlContent = null;
            try {
                __log.info(`[Migrations] Ready to execute sql script: ${fileName}, use database: ${dbName}.`);
                sqlContent = fs.readFileSync(file, 'utf8');
                await db.execute(sqlContent);
                __log.info(`[Migrations] Execute sql script: ${fileName} success.`);
            } catch (err) {
                failedReason = err?.stack ?? err?.message ?? 'Unknown failed';
                anyFailed = true;
                const failedMessage = `Execute sql script: ${fileName} failed. Cause: ${err?.message ?? 'Unknown failed'}`;
                anyFailedReason.push(failedMessage);
                __log.error(`[Migrations] ${failedMessage}`);
            } finally {
                executionResult.push({ failedReason, file, fileName, fileContent: sqlContent });
            }
        }
    }, err => {
        anyFailed = true;
        const failedMessage = `Execute database ${dbName} sql scripts failed. Cause: ${err?.message ?? 'Unknown failed'}`;
        anyFailedReason.push(failedMessage);
        __log.error(`[Migrations] ${failedMessage}`);
    }, dbName);

    const isSelfDb = dbName === migrationsDbName;
    try {
        isSelfDb && await __sqliteDB.reconnect(migrationsDbName);
        const anyFailedReasonStr = anyFailedReason.join(';\n');
        for (const { failedReason, fileName, fileContent } of executionResult) {
            const reason = anyFailed ? (failedReason ?? anyFailedReasonStr) : null;
            await migrationsRep.insertOne(fileName, fileContent, reason, backup?.fileName || '');
        }
        isSelfDb && await __sqliteDB.close(migrationsDbName);
    } catch (ex) {
        anyFailed = true;
        __log.error(`[Migrations] Save execution result failed.`, ex);
    }

    if (!anyFailed) {
        __log.info(`[Migrations] Execute database ${dbName} sql scripts success, remove backup database.`);
        backup && removeBackupDatabase(backup.file);
    } else {
        __log.info(`[Migrations] Execute database ${dbName} sql scripts failed, restore backup database.`);
        if (backup) {
            await __sqliteDB.close(dbName);
            restoreBackupDatabase(backup.file, backup.sourceFile);
            await __sqliteDB.reconnect(dbName);
        }
    }

    isSelfDb && await __sqliteDB.reconnect(migrationsDbName);
    return !anyFailed;
}

/**
 * 执行单个 `.js` 代码级迁移脚本（支持多库物理备份 + 失败回滚 + 台账记录）
 * @param {{ script: { file: string, fileName: string } }} step
 * @returns {Promise<boolean>} 是否成功
 */
async function executeJsScript(step) {
    const { file, fileName } = step.script;
    let fileContent = null;
    let failedReason = null;
    const backups = [];

    try {
        fileContent = fs.readFileSync(file, 'utf8');
        const imported = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
        const migration = imported?.default;
        if (!migration || typeof migration.up !== 'function') {
            throw new Error(`JS migration ${fileName} must export default { dbs?: string[], up(ctx) }`);
        }

        const targetDbs = Array.isArray(migration.dbs)
            ? Array.from(new Set(migration.dbs.map((d) => String(d || '').trim()).filter(Boolean)))
            : [];

        for (const dbName of targetDbs) {
            await __sqliteDB.close(dbName);
            const backup = backupDatabase(dbName);
            await __sqliteDB.reconnect(dbName);
            if (backup) backups.push(backup);
        }

        __log.info(`[Migrations] Ready to execute js migration: ${fileName}, target dbs: [${targetDbs.join(', ')}].`);
        await migration.up({
            sqliteDB: __sqliteDB,
            env: __env,
            log: __log
        });
        __log.info(`[Migrations] Execute js migration: ${fileName} success.`);
    } catch (err) {
        failedReason = err?.stack ?? err?.message ?? 'Unknown failed';
        __log.error(`[Migrations] Execute js migration: ${fileName} failed. Cause: ${err?.message ?? 'Unknown failed'}`);
    }

    const backupNames = backups.map((b) => b.fileName).join(',');
    let saved = true;
    try {
        await migrationsRep.insertOne(fileName, fileContent, failedReason, backupNames);
    } catch (ex) {
        saved = false;
        failedReason = failedReason || ex?.stack || ex?.message || 'Save execution result failed';
        __log.error(`[Migrations] Save js migration result failed.`, ex);
    }

    const success = !failedReason && saved;
    if (success) {
        for (const backup of backups) {
            removeBackupDatabase(backup.file);
        }
    } else if (backups.length > 0) {
        __log.info(`[Migrations] Execute js migration ${fileName} failed, restore ${backups.length} backup database(s).`);
        for (const backup of backups) {
            await __sqliteDB.close(backup.dbName);
            restoreBackupDatabase(backup.file, backup.sourceFile);
            await __sqliteDB.reconnect(backup.dbName);
        }
    }

    return success;
}

/**
 * 执行数据库自动化版本迁移（统一支持 `.sql` 与 `.js` 脚本）
 * 1. 扫描未执行的 `.sql` / `.js` 脚本，按 `(batchDir, sort)` 全局保序编排
 * 2. 对受影响的库进行自动物理快照备份
 * 3. 顺序执行 SQL 事务组或 JS 迁移函数，记录台账至 `execution.db -> migrations`
 * 4. 若发生异常自动还原备份并阻断同批次后续依赖脚本，全部成功则自动清理临时备份
 * @returns {Promise<void>}
 */
export async function doMigrations() {
    const plan = await lookupExecutionPlan();
    if (plan.length === 0) return;

    const failedBatches = new Set();

    for (const step of plan) {
        if (step.batchDir && failedBatches.has(step.batchDir)) {
            const label = step.kind === 'sql-group'
                ? step.scripts.map((s) => s.fileName).join(', ')
                : step.script.fileName;
            __log.warn(`[Migrations] Skip migration(s) due to earlier failure in batch ${step.batchDir}: ${label}`);
            continue;
        }

        const ok = step.kind === 'sql-group'
            ? await executeSqlGroup(step)
            : await executeJsScript(step);

        if (!ok && step.batchDir) {
            failedBatches.add(step.batchDir);
        }
    }
}
