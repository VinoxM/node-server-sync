/**
 * 一次性版本化数据迁移：将 magic_book.db -> sync_devices 存量记录幂等迁移至 account.db -> user_devices
 */

function inferClientIdFromPlatform(platform) {
    const p = String(platform || '').trim().toLowerCase();
    if (p === 'android') return 'magic-book-android';
    if (p.includes('pwa') || p === 'web') return 'magic-book-pwa';
    if (p.includes('vscode')) return 'magic-book-vscode';
    return 'magic-book-desktop';
}

export default {
    dbs: ['account'],

    async up({ sqliteDB, log }) {
        let rows = [];
        try {
            const res = await sqliteDB.selectAll(
                'SELECT uid, device_id AS deviceId, device_name AS deviceName, platform, '
                + 'last_active_time AS lastActiveTime, create_time AS createTime, token_hash AS tokenHash '
                + 'FROM sync_devices',
                [],
                { print: false },
                'magic_book'
            );
            rows = Array.isArray(res?.data) ? res.data : [];
        } catch (err) {
            log?.warn?.(`[Migrations] Skip sync_devices migration (source table unavailable): ${err?.message || err}`);
            return;
        }

        if (rows.length === 0) {
            log?.info?.('[Migrations] No legacy sync_devices rows to migrate.');
            return;
        }

        const now = new Date().toISOString();
        let migrated = 0;

        for (const row of rows) {
            const uid = Number(row.uid);
            const deviceId = String(row.deviceId || '').trim();
            if (!Number.isFinite(uid) || uid <= 0 || !deviceId) continue;

            const clientId = inferClientIdFromPlatform(row.platform);
            const deviceName = String(row.deviceName || 'Magic Book Device').trim().slice(0, 100);
            const platform = String(row.platform || 'desktop').trim().slice(0, 32);
            const lastActiveTime = row.lastActiveTime || now;
            const createTime = row.createTime || lastActiveTime;
            const tokenHash = row.tokenHash || null;

            const execRes = await sqliteDB.insert(
                'INSERT OR IGNORE INTO user_devices '
                + '(uid, client_id, device_id, device_name, custom_name, platform, token_hash, last_login_ip, last_user_agent, last_active_time, create_time) '
                + 'VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?)',
                [uid, clientId, deviceId, deviceName, platform, tokenHash, lastActiveTime, createTime],
                { print: false },
                'account'
            );
            if (Number(execRes?.rowsAffected || 0) > 0) {
                migrated++;
            }
        }

        log?.info?.(`[Migrations] Migrated ${migrated} / ${rows.length} legacy sync_devices row(s) into account.db -> user_devices.`);
    }
};
