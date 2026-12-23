-- ==============================================================================
-- 迁移说明: 新增 Tailscale 受管机器清理与演练审计日志表 (tailscale.db)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS tailscale_machine_cleanup_log (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `run_type` VARCHAR(24) NOT NULL,
  `trigger_by` VARCHAR(64) NOT NULL,
  `action` VARCHAR(32) NOT NULL,
  `node_id` VARCHAR(64) DEFAULT NULL,
  `hostname` VARCHAR(100) DEFAULT NULL,
  `matched_device` VARCHAR(64) DEFAULT NULL,
  `offline_days` REAL DEFAULT NULL,
  `reason` VARCHAR(128) DEFAULT NULL,
  `detail` TEXT DEFAULT NULL,
  `create_time` DATETIME NOT NULL
);
CREATE INDEX IF NOT EXISTS `idx_ts_cleanup_log_time` ON tailscale_machine_cleanup_log(`create_time` DESC, `id` DESC);
CREATE INDEX IF NOT EXISTS `idx_ts_cleanup_log_node` ON tailscale_machine_cleanup_log(`node_id`, `create_time`);
