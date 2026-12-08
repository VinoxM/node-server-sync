-- ==============================================================================
-- 迁移说明: 全生态统一用户设备管理表 (account.db -> user_devices)
-- 替代分散在 magic_book.db 的 sync_devices，统一纳管所有客户端设备与会话绑定
-- ==============================================================================

CREATE TABLE IF NOT EXISTS user_devices (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uid` INTEGER NOT NULL,
  `client_id` VARCHAR(64) NOT NULL,
  `device_id` VARCHAR(64) NOT NULL,
  `device_name` VARCHAR(100) NOT NULL,
  `custom_name` VARCHAR(64) DEFAULT NULL,
  `platform` VARCHAR(32) NOT NULL DEFAULT 'web',
  `token_hash` VARCHAR(64) DEFAULT NULL,
  `last_login_ip` VARCHAR(64) DEFAULT NULL,
  `last_user_agent` VARCHAR(200) DEFAULT NULL,
  `last_active_time` DATETIME NOT NULL,
  `create_time` DATETIME NOT NULL,
  CONSTRAINT `idx_user_devices_uid_client_device` UNIQUE (`uid`, `client_id`, `device_id`)
);
CREATE INDEX IF NOT EXISTS `idx_user_devices_uid_active` ON user_devices(`uid`, `last_active_time` DESC);
CREATE INDEX IF NOT EXISTS `idx_user_devices_uid_device` ON user_devices(`uid`, `device_id`);
CREATE INDEX IF NOT EXISTS `idx_user_devices_token_hash` ON user_devices(`token_hash`);
