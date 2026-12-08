ALTER TABLE auth_user RENAME TO auth_user_old;

CREATE TABLE auth_user (
  `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uname` varchar(50) NOT NULL,
  `nickname` varchar(50) DEFAULT NULL,
  `password` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'active',
  `disabled_at` datetime DEFAULT NULL,
  `update_time` datetime,
  `create_time` datetime NOT NULL,
  CONSTRAINT `idx_uname` UNIQUE (`uname`)
);

INSERT INTO auth_user (
  `id`,
  `uname`,
  `nickname`,
  `password`,
  `status`,
  `disabled_at`,
  `update_time`,
  `create_time`
)
SELECT
  `id`,
  `uname`,
  `uname`,
  `password`,
  'active',
  NULL,
  `update_time`,
  `create_time`
FROM auth_user_old
ORDER BY `id`;

DROP TABLE auth_user_old;

CREATE INDEX `idx_auth_user_status` ON auth_user(`status`);
