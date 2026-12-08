import { join } from 'path';
import { tryStartApplication } from './support.js';
import { doMigrations } from './modules/migrations/migrationsService.js';
import { runPostServerBootstraps, runPreServerBootstraps } from './bootstrap/index.js';
import { startServer } from './api/index.js';
import { startSchedule } from './jobs/scheduleDispatcher.js';

const rootPath = join(import.meta.dirname, "../");

async function start() {
    await doMigrations();
    await runPreServerBootstraps();
    await startServer();
    await runPostServerBootstraps();
    await startSchedule();
}

tryStartApplication(rootPath, start);
