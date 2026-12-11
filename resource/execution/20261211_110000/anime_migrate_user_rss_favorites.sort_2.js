/**
 * 一次性版本化跨库数据迁移：将 account.db -> user_rss_favorites 存量记录幂等迁移至 anime.db -> user_rss_favorites
 * 注：不删除 account.db 残留旧表，保障上线窗口期可无损回滚。
 */
export default {
    dbs: ['anime'],

    async up({ sqliteDB, log }) {
        let rows = [];
        try {
            const res = await sqliteDB.selectAll(
                'SELECT uid, rss_subs_id AS rssSubscribeId FROM user_rss_favorites ORDER BY id ASC',
                [],
                { print: false },
                'account'
            );
            rows = Array.isArray(res?.data) ? res.data : [];
        } catch (err) {
            log?.info?.(`[Migrations] Skip user_rss_favorites migration (legacy account table unavailable): ${err?.message || err}`);
            return;
        }

        if (rows.length === 0) {
            log?.info?.('[Migrations] No legacy user_rss_favorites rows to migrate.');
            return;
        }

        let migrated = 0;
        await sqliteDB.getTransactionDB(async (tx) => {
            for (const row of rows) {
                const uid = Number(row.uid);
                const rssSubsId = Number(row.rssSubscribeId);
                if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(rssSubsId) || rssSubsId <= 0) {
                    continue;
                }
                const execRes = await tx.insert(
                    'INSERT OR IGNORE INTO user_rss_favorites (uid, rss_subs_id) VALUES (?, ?)',
                    [uid, rssSubsId],
                    { print: false }
                );
                if (Number(execRes?.rows || 0) > 0) {
                    migrated++;
                }
            }
        }, null, 'anime');

        log?.info?.(`[Migrations] Migrated ${migrated} / ${rows.length} legacy user_rss_favorites row(s) from account.db into anime.db.`);
    }
};
