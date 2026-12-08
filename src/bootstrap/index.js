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
