-- ==============================================================================
-- 迁移说明: 为 channel_notification 增加多用户受众路由字段与复合索引
-- 全部存量通知自动归属 scope_type='permission', scope_value='ops:notification:read'
-- ==============================================================================

ALTER TABLE `channel_notification` ADD COLUMN `scope_type` VARCHAR(24) NOT NULL DEFAULT 'permission';
ALTER TABLE `channel_notification` ADD COLUMN `scope_value` VARCHAR(64) NOT NULL DEFAULT 'ops:notification:read';

CREATE INDEX IF NOT EXISTS `idx_channel_notification_scope_id`
  ON `channel_notification` (`scope_type`, `scope_value`, `id`);
