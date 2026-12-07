-- ==============================================================================
-- 迁移说明: 用户多角色关联表 (account.db -> user_roles)
-- 1. CREATE TABLE IF NOT EXISTS 100% 幂等，不改动既有 auth_user 表结构
-- 2. 存量用户在 user_roles 中无记录时默认拥有 ['user'] 基准角色，无需数据回填
-- 3. 索引 idx_user_roles_role 支持高效统计 admin 数量（防最后一个管理员被移除）
-- ==============================================================================

CREATE TABLE IF NOT EXISTS user_roles (
  `uid` INTEGER NOT NULL,
  `role` VARCHAR(32) NOT NULL,
  `create_time` DATETIME NOT NULL,
  PRIMARY KEY (`uid`, `role`)
);
CREATE INDEX IF NOT EXISTS `idx_user_roles_role` ON user_roles(`role`, `uid`);
