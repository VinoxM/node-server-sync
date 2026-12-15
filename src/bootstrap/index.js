import { doMigrations } from '#modules/migrations/migrationsService.js';
import { startServer } from '#api/index.js';
import { startSchedule } from '#jobs/scheduleDispatcher.js';
import { bootstrapAccountRoles } from '#modules/account/service/accountService.js';
import { initializeAuthTokenStore } from '#modules/authorization/authorizationService.js';
import { initializeMinioRetry } from '#modules/media/service/minio/mediaMinioRetryStore.js';
import { aria2SocketInitialize } from '#core/instance/aria2Socket.js';
import { registerAria2TaskListeners } from '#modules/media/service/mediaTaskService.js';
import { ipBlocker } from '#core/instance/ipBlocker.js';
import { tokenBucket } from '#core/instance/tokenBucket.js';
import { sseInitialize } from '#modules/socket/sseStorage.js';
import { initializeMinioClient } from '#core/instance/minioClient.js';

/**
 * HTTP 服务启动前执行的幂等引导与内存状态恢复
 */
export async function runPreServerBootstraps() {
    await bootstrapAccountRoles();
    initializeAuthTokenStore();
    await initializeMinioRetry();
}

/**
 * HTTP 服务启动后执行的外部连接、事件监听与限流器初始化
 */
export async function runPostServerBootstraps() {
    aria2SocketInitialize();
    registerAria2TaskListeners();
    ipBlocker.start();
    tokenBucket.start();
    await sseInitialize();
    initializeMinioClient();
}

/**
 * 标准应用五阶段启动编排（主入口与临时调试服务共用，确保引导逻辑一致）
 * @param {object} [options={}]
 * @param {import('#types/socketTypes.d.ts').ServerStartOptions} [options.serverOptions={}] - 透传给 startServer 的扩展选项
 * @param {boolean} [options.withMigrations=true] - 是否执行数据库迁移
 * @param {boolean} [options.withPreBootstraps=true] - 是否执行服务启动前引导
 * @param {boolean} [options.withPostBootstraps=true] - 是否执行服务启动后引导
 * @param {boolean} [options.withSchedule=true] - 是否启动定时任务调度器
 * @returns {Promise<void>}
 */
export async function startApplication(options = {}) {
    const {
        serverOptions = {},
        withMigrations = true,
        withPreBootstraps = true,
        withPostBootstraps = true,
        withSchedule = true
    } = options;

    if (withMigrations) await doMigrations();
    if (withPreBootstraps) await runPreServerBootstraps();
    await startServer(serverOptions);
    if (withPostBootstraps) await runPostServerBootstraps();
    if (withSchedule) await startSchedule();
}
