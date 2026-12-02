ALTER TABLE rss_episode_failed RENAME TO rss_episode_failed_old;

CREATE TABLE rss_episode_failed (
    `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    `rss_task_id` integer NOT NULL,
    `rss_subs_id` integer NOT NULL,
    `episode` varchar(10) DEFAULT NULL,
    `minio_link` varchar(500) DEFAULT NULL,
    `root_path` varchar(500) NOT NULL,
    `file_name` varchar(500) NOT NULL,
    `status` varchar(2) NOT NULL DEFAULT '0',
    `reason` varchar(4) NOT NULL,
    `error_message` text DEFAULT NULL,
    `retry_count` integer NOT NULL DEFAULT 0,
    `ai_episode` varchar(10) DEFAULT NULL,
    `ai_status` integer NOT NULL DEFAULT 0,
    `create_time` datetime NOT NULL,
    `update_time` datetime DEFAULT NULL,
    CONSTRAINT `idx_rss_epf_task_file` UNIQUE (`rss_task_id`, `file_name`)
);

INSERT INTO rss_episode_failed (
    `id`,
    `rss_task_id`,
    `rss_subs_id`,
    `episode`,
    `minio_link`,
    `root_path`,
    `file_name`,
    `status`,
    `reason`,
    `error_message`,
    `retry_count`,
    `ai_episode`,
    `ai_status`,
    `create_time`,
    `update_time`
)
SELECT
    `id`,
    `rss_task_id`,
    `rss_subs_id`,
    `episode`,
    `minio_link`,
    `root_path`,
    `file_name`,
    CASE WHEN CAST(`reason` AS TEXT) = '3' THEN '2' ELSE '0' END,
    CASE WHEN CAST(`reason` AS TEXT) = '3' THEN '0' ELSE CAST(`reason` AS TEXT) END,
    NULL,
    0,
    NULL,
    0,
    `create_time`,
    `create_time`
FROM rss_episode_failed_old
WHERE `id` IN (
    SELECT MAX(`id`) FROM rss_episode_failed_old GROUP BY `rss_task_id`, `file_name`
)
ORDER BY `id`;

DROP TABLE rss_episode_failed_old;

CREATE INDEX IF NOT EXISTS `idx_rss_epf_subs_id` ON rss_episode_failed(`rss_subs_id`);
CREATE INDEX IF NOT EXISTS `idx_rss_epf_task_id` ON rss_episode_failed(`rss_task_id`);
CREATE INDEX IF NOT EXISTS `idx_rss_epf_status` ON rss_episode_failed(`status`);
