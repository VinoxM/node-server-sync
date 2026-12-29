# Agent 工作规范 (`node-server`)

> 本仓库为统一后端服务（Node.js ESM + Express 5 + SQLite/LibSQL + Redis），服务于 `node-manage` / `node-media` / `node-anime` / `magic-book` 等客户端。在此目录工作的 Agent 须遵循以下约束。

## 一、变更设计与 `todo/` 留档工作流

1. **必须先出设计文档、经用户确认后再实施**的场景：
   - 新功能开发、新模块/新接口契约设计；
   - 数据库表结构（DDL）变更、索引新增/调整及升迁 SQL 编写；
   - 核心基础设施或跨多文件架构重构；
   - 涉及前端兄弟仓库（`node-manage` / `node-media` / `node-anime`）联调的改造。
2. **可直接执行（免建文档）**的场景：
   - 单点 Bug 修复、简单注释/文案调整、纯调研/性能分析问答；
   - 用户明确要求“直接实施”的任务。
3. **文档目录与命名规范**：
   - 统一存放在根目录 `todo/` 下，按单一功能拆分命名为 `todo/Todo-{Feature}.md`（PascalCase，如 `todo/Todo-Schedule.md`、`todo/Todo-MediaPlayHistory.md`），不把多个不相关功能堆入同一个大文件；
   - 跨仓库联调功能需在各自项目的 `todo/` 目录维护本端设计与清单，并互相引用对应文档路径；
   - **每篇 `todo/*.md` 文首（标题下方）必须记录时间节点信息**：至少包含 `创建时间` 与 `最后更新` 日期（格式 `YYYY-MM-DD`）；
   - `todo/` 与 `*.md` 已配置在 `.dockerignore` 中，不会打入生产镜像。
4. **实施闭环与历史留档**：
   - 功能实施并完成验证后，**必须回填更新**对应 `todo/Todo-{Feature}.md` 中的 Checklist，明确区分已完成自动验证（`[x]`）与待联调项（`[ ]`），作为项目变更历史留档。

## 二、工程与安全约定

- **数据库与迁移**：
  - 修改表结构或索引时，须同步维护 `resource/application-sqlite.yaml` 并在 `resource/execution/` 下编写幂等升迁 SQL（如 `IF NOT EXISTS`）；
  - 严禁擅自更改 SQLite `journal_mode`（单文件备份策略依赖当前模式）；验证查询/迁移时仅在内存库或临时副本中测试，不直接污染 `db/*.db`。
- **错误处理与安全**：
  - 不向前端响应或 SSE 流直接透传原始 JS 运行时 `Error.message`；业务错误通过 `__throwMessage` 抛出并读取 `error?.msg`，未知异常记入 `__log.error` 并返回安全兜底提示。
- **定时任务与通知规范**：
  - 新增或修改 `src/jobs/schedule/` 任务时，使用 `defineScheduleJob` 并补全 `meta`（`title`、`description`、`group`、`tags`、`order` 等，分组常量引用 `SCHEDULE_GROUP`）；
  - 新增业务通知事件时遵循领域收敛原则（主 `event` + `extra.action`），避免碎片化事件命名。
- **验证要求**：
  - 代码改动后至少运行 `node --check` 校验语法，核心查询/业务逻辑尽量在隔离内存环境跑单测或 `EXPLAIN QUERY PLAN` 验证。
