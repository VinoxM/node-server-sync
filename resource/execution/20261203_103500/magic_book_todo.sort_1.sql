-- ==============================================================================
-- 迁移说明: Magic Book 轻量云端待办页签快照表 (Todo Tabs & Items)
-- 1. 新建 todo_tabs 待办页签快照表（支持 Fractional Indexing rank 排序与 LWW client_timestamp）
-- 2. 新建 todo_items 待办条目快照表（支持按页签/完成状态复合索引与 Keyset 快照分页索引）
-- ==============================================================================

CREATE TABLE IF NOT EXISTS todo_tabs (
  `id` VARCHAR(36) PRIMARY KEY NOT NULL,
  `uid` INTEGER NOT NULL,
  `title` VARCHAR(64) NOT NULL,
  `color` VARCHAR(16) NOT NULL DEFAULT '',
  `icon` VARCHAR(32) NOT NULL DEFAULT '',
  `rank` VARCHAR(64) NOT NULL,
  `linked_profile_id` VARCHAR(64) DEFAULT NULL,
  `is_archived` INTEGER NOT NULL DEFAULT 0,
  `client_version` BIGINT NOT NULL DEFAULT 1,
  `client_timestamp` BIGINT NOT NULL DEFAULT 0,
  `is_deleted` INTEGER NOT NULL DEFAULT 0,
  `update_time` DATETIME NOT NULL,
  `create_time` DATETIME NOT NULL,
  CONSTRAINT `idx_todo_tabs_uid_id` UNIQUE (`uid`, `id`)
);
CREATE INDEX IF NOT EXISTS `idx_todo_tabs_query` ON todo_tabs(`uid`, `is_deleted`, `rank`);

CREATE TABLE IF NOT EXISTS todo_items (
  `id` VARCHAR(36) PRIMARY KEY NOT NULL,
  `uid` INTEGER NOT NULL,
  `tab_id` VARCHAR(36) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `note` TEXT NOT NULL DEFAULT '',
  `is_done` INTEGER NOT NULL DEFAULT 0,
  `priority` INTEGER NOT NULL DEFAULT 0,
  `rank` VARCHAR(64) NOT NULL,
  `done_time` BIGINT DEFAULT NULL,
  `client_version` BIGINT NOT NULL DEFAULT 1,
  `client_timestamp` BIGINT NOT NULL DEFAULT 0,
  `is_deleted` INTEGER NOT NULL DEFAULT 0,
  `update_time` DATETIME NOT NULL,
  `create_time` DATETIME NOT NULL,
  CONSTRAINT `idx_todo_items_uid_id` UNIQUE (`uid`, `id`)
);
CREATE INDEX IF NOT EXISTS `idx_todo_items_query` ON todo_items(`uid`, `tab_id`, `is_deleted`, `is_done`, `rank`);
CREATE INDEX IF NOT EXISTS `idx_todo_items_snapshot` ON todo_items(`uid`, `is_deleted`, `id`);
