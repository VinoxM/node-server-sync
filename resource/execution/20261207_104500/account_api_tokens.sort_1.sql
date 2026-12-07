-- ==============================================================================
-- 迁移说明: 多用户个人访问令牌表 (account.db -> user_api_tokens)
-- 用于远程 MCP (/mcp/todo) 等非交互式 Agent 场景的最小权限 Bearer 鉴权
-- 仅存储 SHA-256 哈希与公开前缀，严禁落盘明文令牌
-- ==============================================================================

CREATE TABLE IF NOT EXISTS user_api_tokens (
  `id` VARCHAR(36) PRIMARY KEY NOT NULL,
  `uid` INTEGER NOT NULL,
  `name` VARCHAR(64) NOT NULL,
  `token_prefix` VARCHAR(20) NOT NULL,
  `token_hash` VARCHAR(64) NOT NULL,
  `scopes` TEXT NOT NULL,
  `last_used_time` DATETIME DEFAULT NULL,
  `last_used_ip` VARCHAR(64) DEFAULT NULL,
  `expire_time` DATETIME DEFAULT NULL,
  `is_revoked` INTEGER NOT NULL DEFAULT 0,
  `create_time` DATETIME NOT NULL,
  CONSTRAINT `idx_user_api_tokens_hash` UNIQUE (`token_hash`)
);
CREATE INDEX IF NOT EXISTS `idx_user_api_tokens_uid` ON user_api_tokens(`uid`, `is_revoked`, `create_time`);
