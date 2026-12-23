/**
 * 幂等为 tailscale.db -> tailscale_device_key 补齐 protect_machine 白名单保护列
 * 兼容全新初始化库（已由 DDL 建列）与历史升级库。
 */
export default {
    dbs: ['tailscale'],

    async up({ sqliteDB, log }) {
        const res = await sqliteDB.selectAll(
            'PRAGMA table_info(tailscale_device_key)',
            [],
            { print: false },
            'tailscale'
        );
        const columns = Array.isArray(res?.data) ? res.data : [];
        if (columns.length === 0) {
            log?.info?.('[Migrations] tailscale_device_key table does not exist yet, skipping protect_machine column migration.');
            return;
        }
        const exists = columns.some((col) => String(col?.name || '').toLowerCase() === 'protect_machine');
        if (exists) {
            log?.info?.('[Migrations] tailscale_device_key.protect_machine already exists, skipping.');
            return;
        }
        await sqliteDB.update(
            'ALTER TABLE tailscale_device_key ADD COLUMN `protect_machine` INTEGER NOT NULL DEFAULT 0',
            [],
            { print: false },
            'tailscale'
        );
        log?.info?.('[Migrations] Added protect_machine column to tailscale_device_key.');
    }
};
