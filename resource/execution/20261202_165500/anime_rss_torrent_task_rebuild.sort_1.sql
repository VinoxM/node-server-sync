ALTER TABLE rss_torrent_task ADD COLUMN `error_message` text DEFAULT NULL;
ALTER TABLE rss_torrent_task ADD COLUMN `create_time` datetime DEFAULT NULL;
ALTER TABLE rss_torrent_task ADD COLUMN `update_time` datetime DEFAULT NULL;

CREATE INDEX IF NOT EXISTS `idx_rss_tt_hash` ON rss_torrent_task(`torrent_hash`);
CREATE INDEX IF NOT EXISTS `idx_rss_tt_status` ON rss_torrent_task(`status`);
