import { tryStartApplication } from './support.js';
import { join } from 'path';
import { startServer } from './api/index.js';
import { startSchedule } from './jobs/scheduleDispatcher.js';
import { aria2SocketInitialize } from './core/instance/aria2Socket.js';
import { registerAria2TaskListeners } from './modules/media/service/mediaTaskService.js';
import { sseInitialize } from './modules/socket/sseStorage.js';
import { initializeAuthTokenStore } from './modules/authorization/authorizationService.js';
import { ipBlocker } from './core/instance/ipBlocker.js';
import { tokenBucket } from './core/instance/tokenBucket.js';
import { initializeMinioClient } from './core/instance/minioClient.js';
import { initializeMinioRetry } from './modules/media/service/minio/mediaMinioRetryStore.js';
import { doMigrations } from './modules/migrations/migrationsService.js';
import { bootstrapAccountRoles } from './modules/account/service/accountService.js';

const rootPath = join(import.meta.dirname, "../");

async function start() {
    await doMigrations();
    await bootstrapAccountRoles();
    initializeAuthTokenStore();
    await initializeMinioRetry();
    await startServer();
    aria2SocketInitialize();
    registerAria2TaskListeners();
    ipBlocker.start();
    tokenBucket.start();
    await sseInitialize();
    initializeMinioClient();
    await startSchedule();
}

tryStartApplication(rootPath, start);