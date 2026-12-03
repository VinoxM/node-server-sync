ALTER TABLE rss_result ADD COLUMN `ai_status` integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS `idx_rss_result_ep_ai` ON rss_result(`episode`, `ai_status`);
