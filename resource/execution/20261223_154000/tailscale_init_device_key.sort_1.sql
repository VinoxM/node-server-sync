-- ==============================================================================
-- 迁移说明: 初始化 Tailscale 独立数据库与受管设备 Auth-Key 映射表 (tailscale.db)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS tailscale_device_key (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `device` VARCHAR(64) NOT NULL,
  `hostname` VARCHAR(100) DEFAULT NULL,
  `tag` VARCHAR(64) NOT NULL DEFAULT 'tag:mihomo-client',
  `key_id` VARCHAR(64) DEFAULT NULL,
  `auth_key_cipher` TEXT DEFAULT NULL,
  `reusable` INTEGER NOT NULL DEFAULT 1,
  `ephemeral` INTEGER NOT NULL DEFAULT 1,
  `preauthorized` INTEGER NOT NULL DEFAULT 1,
  `expiry_seconds` INTEGER NOT NULL DEFAULT 7776000,
  `key_created_at` DATETIME DEFAULT NULL,
  `key_expires_at` DATETIME DEFAULT NULL,
  `prev_key_id` VARCHAR(64) DEFAULT NULL,
  `prev_key_revoke_after` DATETIME DEFAULT NULL,
  `enabled` INTEGER NOT NULL DEFAULT 1,
  `status` VARCHAR(24) NOT NULL DEFAULT 'active',
  `remark` VARCHAR(255) DEFAULT NULL,
  `last_rotated_at` DATETIME DEFAULT NULL,
  `last_sync_at` DATETIME DEFAULT NULL,
  `create_time` DATETIME NOT NULL,
  `update_time` DATETIME NOT NULL,
  CONSTRAINT `idx_ts_device_unique` UNIQUE (`device`)
);
CREATE INDEX IF NOT EXISTS `idx_ts_device_key_id` ON tailscale_device_key(`key_id`);
CREATE INDEX IF NOT EXISTS `idx_ts_device_status_expires` ON tailscale_device_key(`enabled`, `status`, `key_expires_at`);
