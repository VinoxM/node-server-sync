-- ==============================================================================
-- 迁移说明: 番剧 RSS 订阅收藏表归位至 anime 库 (anime.db -> user_rss_favorites)
-- 补齐 AUTOINCREMENT 与覆盖索引 idx_user_rss_favorites_subs_id(rss_subs_id, uid)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS user_rss_favorites (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uid` INTEGER NOT NULL,
  `rss_subs_id` INTEGER NOT NULL,
  CONSTRAINT `idx_uid_rss_id` UNIQUE (`uid`, `rss_subs_id`)
);
CREATE INDEX IF NOT EXISTS `idx_user_rss_favorites_subs_id` ON user_rss_favorites(`rss_subs_id`, `uid`);
