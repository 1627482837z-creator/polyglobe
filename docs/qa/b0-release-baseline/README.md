# B0 发布基线冻结与版本整合 · 只读证据目录

- 采集时间：2026-12-23 23:54（CST）
- 对应计划：`docs/POLYGLOBE-B0-RELEASE-BASELINE-PLAN.md`
- 约束：本目录全部为只读检查快照；未执行合并、提交、推送、创建分支/tag/worktree，未操作 Railway/GitHub/生产数据库/API Key。

## 文件索引

| 文件 | 内容 |
|---|---|
| `git-topology.txt` | `origin/main` 与 `release/x-live` 远端查询、分支/worktree、共同祖先 `56192c6`、ahead/behind、提交图、唯一提交清单、工作区计数（快照：10 modified / 486 untracked / 0 staged） |
| `local-worktree-inventory.txt` | 本地 `D:\polyglobe` 已跟踪 diff 统计、未跟踪分类与体量、关键路径、目录大小 |
| `local-untracked-files.txt` | 本地全部未跟踪文件路径清单（`core.quotepath=false`） |
| `x-release-worktree-inventory.txt` | `D:\polyglobe-x-release` 脏工作区 24 项改动（12 modified + 12 untracked）、与 `origin/main` 及本地 main 的重叠关系 |
| `migration-impact.txt` | drizzle 迁移文件对比、`0022_ai_intel.sql` 新增对象、AI 使用主库 `app.db`、X 独立 `x.db` 的连接说明 |
| `deployment-config-scan.txt` | 无 `.github`、无 `railway.toml`、Dockerfile 内容、生产 `b9aa00a` 健康与 bundle 扫描快照 |

## 关键事实

1. 共同祖先 `56192c6`；本地 `main` `32ff0a3` 相对 `origin/main` `b9aa00a` 为 **ahead 3 / behind 5**。
2. 两条已提交代码线只有 4 个已跟踪文件重叠：`.env.example`、`client/src/App.tsx`、`client/src/components/FeedTabs.tsx`、`server/src/index.ts`。
3. 本地未跟踪/未提交内容包含地图引擎 9 文件、行政区数据约 20.5 MB、AI B3/B4 未提交代码以及 101 MB QA 证据；地图与行政区数据必须在 B0 纳入版本管理。
4. **新发现**：`D:\polyglobe-x-release` 工作区有 24 项未提交改动，含 SocialData、双供应商配置、X Intelligence、`globeFocus` 自动聚焦地球；基于 `3fcf728`（落后 `origin/main` 3 个提交），与 `origin/main` 5 个文件直接重叠。默认不并入 B0 候选，先原样备份，待 B3 决策。
5. 数据库：本地相对 `origin/main` 只新增 `drizzle/0022_ai_intel.sql`（7 张加法 `ai_*` 表），无编号/内容冲突；X 使用独立 `x.db`。当前 AI 表位于主库 `app.db` 的逻辑独立表中，并非物理独立 `ai.db`，需在 B3 前确认口径。
6. 发布控制：仓库无 `.github` 工作流、无 `railway.toml`；审计期间生产已随外部推送自动从 `892b7b0` 更新到 `b9aa00a`。生产保护与停止 `main` 自动部署需在 Railway/GitHub 控制台执行。
7. 更正：`origin/main:.env.example` 有 4 个未注释键，但含 X 配置注释模板；本地增加 AI 配置注释模板，整合时合并两段而非重建。