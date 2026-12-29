-- ==============================================================================
-- 迁移说明: 为 videos 表新增 create_time 排序索引，支持创建时间排序检索
-- ==============================================================================

CREATE INDEX IF NOT EXISTS `idx_video_create_time` ON videos(`create_time`);
CREATE INDEX IF NOT EXISTS `idx_videos_cat_create` ON videos(`category_id`, `create_time` DESC, `id` DESC);
CREATE INDEX IF NOT EXISTS `idx_videos_cat_author_create` ON videos(`category_id`, `author_id`, `create_time` DESC, `id` DESC);
