ALTER TABLE video_minio ADD COLUMN `error_message` text DEFAULT NULL;
ALTER TABLE video_minio ADD COLUMN `update_time` datetime DEFAULT NULL;

CREATE INDEX IF NOT EXISTS `idx_video_minio_status` ON video_minio(`status`);

ALTER TABLE aria2_task ADD COLUMN `error_message` text DEFAULT NULL;
ALTER TABLE aria2_task ADD COLUMN `update_time` datetime DEFAULT NULL;

CREATE INDEX IF NOT EXISTS `idx_aria2_task_status` ON aria2_task(`status`);
CREATE INDEX IF NOT EXISTS `idx_aria2_task_minio_id` ON aria2_task(`minio_id`);
