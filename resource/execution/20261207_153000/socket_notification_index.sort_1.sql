-- ==============================================================================
-- 迁移说明: 为 channel_notification 补充运维检索组合索引 (socket.db -> channel_notification)
-- 加速既有 WebSocket 增量游标查询及新增的按事件/频道倒序运维排查查询
-- ==============================================================================

CREATE INDEX IF NOT EXISTS `idx_channel_notification_ch_ev_id`
  ON `channel_notification` (`channel`, `event`, `id`);

CREATE INDEX IF NOT EXISTS `idx_channel_notification_ev_id`
  ON `channel_notification` (`event`, `id`);
