CREATE INDEX IF NOT EXISTS `idx_videos_cat_upload` ON videos (`category_id`, `upload_time` DESC);

CREATE INDEX IF NOT EXISTS `idx_videos_cat_size` ON videos (`category_id`, `total_size` DESC);

CREATE INDEX IF NOT EXISTS `idx_videos_cat_author_upload` ON videos (`category_id`, `author_id`, `upload_time` DESC);

DROP INDEX IF EXISTS `idx_video_category`;
