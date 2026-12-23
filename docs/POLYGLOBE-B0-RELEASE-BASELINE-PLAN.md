# POLYGLOBE B0：发布基线冻结与版本整合计划

**阶段 B0 · 第一轮只读检查与方案评审（未执行合并、提交、推送或 Railway 操作）**

| 项目 | 内容 |
|---|---|
| 编制时间 | 2026-12-23 23:55（CST，UTC+8） |
| 计划范围 | B0 发布基线治理：Git 只读盘点、整合计划、冲突处置、数据库迁移影响、Railway/生产保护方案、授权清单 |
| 当前只读基线 | `origin/main` = `b9aa00a`；本地 `D:\polyglobe` `main` = `32ff0a3`；第二 worktree `D:\polyglobe-x-release` `release/x-live` = `3fcf728` |
| 生产只读基线 | `https://polyglobe.up.railway.app/` `/api/health` = `b9aa00a`；客户端 bundle `/assets/index-C4PIr2xU.js`（444,141 字符） |
| 证据目录 | `docs/qa/b0-release-baseline/` |
| 本轮约束 | **只读检查、写计划文档**。未修改业务代码，未创建分支/标签/worktree，未执行 merge/cherry-pick/commit/push，未操作 GitHub/Railway/生产数据库/API Key。 |

> **口径与重要更正**
> 1. 本计划的所有 Git 数字来自 2026-12-23 23:54 的只读快照（新增本计划与证据文档之前）；只读快照为：本地 `D:\polyglobe` 10 个已跟踪文件修改、486 个未跟踪文件（默认 `git status --short` 104 条，`-uall` 496 条；其中 6 个 `docs/qa/b0-release-baseline/` 证据文件是本轮新增证据，不改变业务代码）。本计划文件与证据 README 又会新增少量 docs。
> 2. **B0 只读盘点新发现（审计报告未展开）**：第二 worktree `D:\polyglobe-x-release` 不是干净工作区，而是有 **24 项未提交改动（12 个已跟踪文件修改 + 12 个未跟踪文件）**，包含 `socialdata.ts`、双供应商配置、X Intelligence（`intelligence.ts`、`x_analyses`）以及 `globeFocus.ts` 自动聚焦地球相关代码。它基于过期基线 `3fcf728`，与 `origin/main` 的 TwexAPI 提交存在 5 个文件直接重叠。本计划将其单独列为第四条代码来源并默认排除在首个 B0 候选之外，详见第 2.3 节与决策 D1。
> 3. 审计报告第 9 节中“`.env.example` 仅 4 个键”的准确含义是：`origin/main` 的 `.env.example` 只有 **4 个未注释键**，但包含大量注释形式的配置模板（含 X 的 `XDATA_API_KEY`、`TWEXAPI_KEY` 等）。实际整合时应把远端 X 模板块与本地 AI 模板块合并，而不是重建文件；B0 盘点已修正这一表述。
> 4. 本计划不改变地图数据源（Esri/OpenFreeMap/AWS/NE2 保持现状），不更换视觉参数；数据源授权核查留给 B2。B0 不新增任何动画、地图功能或 AI 功能。

---

## 1. 执行摘要

### 1.1 核心结论

1. 本地 `main`（AI 提交线）与 `origin/main`（生产 X 线）的共同祖先是 **`56192c6`**。本地 `main` 相对 `origin/main` 为 **ahead 3 / behind 5**：本地多出 3 个 AI 提交，远端多出 5 个 X 提交。两条线的文件改动只有 **4 个已跟踪文件重叠**（`.env.example`、`client/src/App.tsx`、`client/src/components/FeedTabs.tsx`、`server/src/index.ts`），没有迁移文件冲突，但本地工作区还有大量未跟踪的地图/行政区/AI 文件（约 20 MB 代码与地理数据 + 101 MB QA 证据）。
2. **不能直接把两个 main 合并，也不能把本地工作区整体推送。** 推荐策略：以 **生产基线 `origin/main` @ `b9aa00a`** 为整合起点（保留已部署的 X 能力与提交历史），在**新的隔离 worktree** 中创建唯一候选分支 **`release/preprod-b0`**，按顺序把本地 AI 提交（`c636c94` → `d77c762` → `32ff0a3`）cherry-pick 过去，再将地图核心、AI 未提交 WIP、整合修改、测试脚本、文档按批次显式提交；全程不碰本地现有两个脏工作区，直到候选验证通过。
3. **第四代码来源需单独保护**：`D:\polyglobe-x-release` 的 24 项脏改动（SocialData/双供应商/X Intelligence/globeFocus）不应丢失，也不应未经审查直接并入 B0 候选。建议先原样备份/归档；是否并入放到 B3 产品与预算决策后单独授权。
4. **发布控制必须先于代码整合落实**：目前仓库没有 `.github/` CI 工作流，没有 `railway.toml`，生产由 Railway 与 `main` 联动自动部署（审计期间外部推送导致 `892b7b0 → b9aa00a` 自动更新）。B0 实施前需由你在 Railway/GitHub 控制台冻结 `main` 的生产自动部署并保护当前生产 `b9aa00a`；本计划只给出操作与验证方案，不执行任何控制台操作。
5. **数据库影响可控但需演练**：本地相对 `origin/main` 只新增一个迁移 `drizzle/0022_ai_intel.sql`（7 张加法表，无 ALTER/DROP），`origin/main` 最新为 `0021`，无迁移文件名冲突；X 使用独立 `data/x.db`，0022 不触碰 X 库。但当前 AI 表实际位于主库 `app.db`（`sqliteDb`），不是物理独立的 `ai.db`；这与“保留 AI 独立分析数据库”的表述存在口径差异，需确认（决策 D2）。生产迁移前必须有 `app.db`/`x.db` 备份与恢复演练。

### 1.2 待你确认的决策（进入实施前）

| 编号 | 决策点 | 推荐方案 | 备选/影响 |
|---|---|---|---|
| **D1** | `D:\polyglobe-x-release` 的 24 项脏改动是否进入 B0 候选？ | **不进入**。原样备份并留待 B3 决策；B0 候选只保留 `origin/main` 已上线的 X（TwexAPI 版本）。 | 若必须包含 SocialData/X Intelligence，需扩大范围，解决与 `b9aa00a` 的 5 个文件冲突，并推翻/重做 X 预算与自动聚焦产品口径；不建议在 B0 做。 |
| **D2** | “保留 AI 独立分析数据库”是物理独立文件还是逻辑独立表？ | B0 按现状整合：AI 的 7 张 `ai_*` 表在主库 `app.db` 内逻辑隔离（不写新闻表）；B3 再决定是否迁移到 `data/ai.db`。 | 若坚持物理独立 `ai.db`，需新增 AI 专用 SQLite 连接/迁移/备份方案，工作量和测试范围明显增加，应单列 B3 子项。 |
| **D3** | 101 MB QA 截图/视频证据是否提交进 Git？ | **默认不提交二进制 QA 证据到 release 代码分支**；只提交本计划、审计报告等 Markdown；证据留在本地/独立归档。 | 若要求全部入库，需要单独一个 docs 提交并接受仓库体积与 Docker 构建上下文变大（最大单文件 `polyglobe-dual-engine-demo.webm` 38.8 MB，未超 GitHub 100 MB 硬限制）。 |
| **D4** | 五个页签顺序 | 建议 `headlines → topics → x → ai → hot`（保留生产现有 X 位置，AI 追加在后）；如产品更喜欢 AI 靠前可改为 `headlines → topics → ai → hot → x`。 | 只影响 UI/键盘顺序与截图，不影响数据边界。 |
| **D5** | 生产保护执行方式 | 由你/授权运维在 Railway 控制台与 GitHub 设置中操作：`main` 停止自动上生产，生产只跟踪受保护的 `production` 分支或改为手动部署；在 B0 实施中增加 CI。 | 我无法从仓库读取或改 Railway/GitHub 设置；未获授权前不操作。 |

### 1.3 B0 候选版本定义（计划产出，尚未创建）

- 候选分支：`release/preprod-b0`，起点 `origin/main` @ `b9aa00a`，创建于隔离 worktree（建议 `D:\polyglobe-release`，当前不存在）。
- 内容：`origin/main` 的 X 实时动态 + 本地 AI 提交与 B3/B4 未提交 AI 代码 + 双引擎地图/行政区数据/资源 + 必要测试与脚本 + 必要的整合文档。
- 不包含：`D:\polyglobe-x-release` 的脏 WIP（D1）、`.env`/密钥、`data/`、`client/dist`、`node_modules`、全量二进制 QA 证据（D3）、调试脚本（可按需筛选）。
- 验收标准：单测/类型检查/完整构建/本地冒烟通过；地图/AI/X 三类接口返回 JSON（非 SPA fallback）；新闻/AI/X 数据边界验证通过；地图核心与行政区数据全部被 Git 跟踪；`git status` 中不再有未跟踪的地图/行政区代码；最终形成候选 tag（建议 `preprod-b0-rc1`）与验证记录，等待 B1 授权。

---

## 2. 只读盘点结果

### 2.1 Git 拓扑与工作区状态

**共同祖先**：`56192c61b95c247e19a3595f0e12245cf76490d8`（简称 `56192c6`）。

```text
56192c6 ──┬─ 911a57a ── 3fcf728 ── 1f65d1d ── 892b7b0 ── b9aa00a   origin/main（生产 b9aa00a）
          │                                   └─ origin/docs/polyglobe-readme-update 分支另有一提交 d812034
          └─ c636c94 ── d77c762 ── 32ff0a3                        本地 main（HEAD 32ff0a3）
                                      │
                                      └─ 工作区：10 个已跟踪文件修改 + 486 个未跟踪文件（含地图/AI/行政区/QA/审计文档）
D:\polyglobe-x-release（release/x-live @ 3fcf728，origin/main 的祖先）
          └─ 工作区：12 个已跟踪文件修改 + 12 个未跟踪文件（SocialData / X Intelligence / globeFocus WIP）
```

| 分支/工作区 | HEAD | 相对 `origin/main` | 状态 |
|---|---|---|---|
| `D:\polyglobe` `main` | `32ff0a3` | ahead 3 / behind 5 | 10 modified、486 untracked（快照）、0 staged、无 stash、无标签；`client/src/map-engine/` 9 个文件全部未跟踪 |
| `origin/main`（`origin/HEAD`） | `b9aa00a` | — | 相对 `56192c6` 改 15 个文件：11 个新 X 文件 + 4 个共享文件修改；无 `map-engine`、无 AI |
| `D:\polyglobe-x-release` `release/x-live` | `3fcf728` | ahead 0 / behind 3 | 祖先关系；**工作区脏：24 项改动**（见 2.3）；本地分支，远端没有 `release/x-live` |
| `release/x-live` 远端 | 不存在 | — | `git ls-remote origin refs/heads/main refs/heads/release/x-live` 仅返回 `b9aa00a refs/heads/main` |

**提交清单**

| 归属 | 提交 | 说明 | 主要文件 |
|---|---|---|---|
| 本地 | `c636c94` | P0 AI 源码审计与升级架构设计 | 仅 1 个架构文档（97 行） |
| 本地 | `d77c762` | AI 基础设施 | 12 文件：`.env.example`、`THIRD-PARTY-NOTICES.md`、`drizzle/0022_ai_intel.sql`、`server/src/ai/*` 基础模块与测试 |
| 本地 | `32ff0a3` | AI 精选主链路与洞察卡片 | 20 文件：`client/src/App.tsx`、`client/src/ai/*`、`api.ts`、`FeedTabs.tsx`、`server/src/index.ts` + `server/src/ai/*` 与测试、2 张 QA 截图、脚本 |
| 远端 | `911a57a` | X 实时动态模块 | `client/src/x/*`、`server/src/x/*`、`App.tsx`、`FeedTabs.tsx`、`server/src/index.ts`、`.env.example` |
| 远端 | `3fcf728` | XDataAPI 1 rps 限速 | `server/src/x/collector.ts` 等 |
| 远端 | `1f65d1d` | 30 分钟采集间隔与跨重启冷却 | `server/src/x/collector.ts`、`store.ts` 等 |
| 远端 | `892b7b0` | TwexAPI 采集器、独立预算与共享 XPost 适配器 | `server/src/x/twexCollector.ts`、`postAdapter.ts`、测试等 |
| 远端 | `b9aa00a` | 官方 AI 与科技账号加入 Twex 轮询 | `server/src/x/collector.ts`、`store.ts`、`twexCollector.ts`、测试 |

### 2.2 文件差异与冲突面（相对共同祖先 `56192c6`）

| 变更集合 | 文件数 | 说明 |
|---|---|---|
| `origin/main` 相对 `56192c6` | 15 | 新增 11 个 X 文件（`client/src/x/XFeedPanel.tsx`、`client/src/x/x.css`、`server/src/x/*` 9 个）+ 修改 `.env.example`、`client/src/App.tsx`、`client/src/components/FeedTabs.tsx`、`server/src/index.ts` |
| 本地 `HEAD` 相对 `56192c6` | 29 | AI 文档/基础设施/精选/卡片/测试/迁移/2 张截图；共享修改 4 个：`.env.example`、`App.tsx`、`FeedTabs.tsx`、`server/src/index.ts` |
| 本地工作区已跟踪修改（相对 HEAD） | 10 | `bun.lock`(+54)、`App.tsx`(+357/−37)、`Globe.tsx`(+258/−30)、`ai/ai.css`(+120)、`api.ts`(+100)、`arrival.css`(±1)、`FeedTabs.tsx`(+15/−6)、`theme.css`(+40)、`package.json`(+2)、`server/src/index.ts`(+51/−1) |
| 两侧已跟踪重叠文件（提交线） | **4** | `.env.example`、`client/src/App.tsx`、`client/src/components/FeedTabs.tsx`、`server/src/index.ts` |
| 两侧已跟踪重叠文件（含本地工作区） | **4**（其中 3 个同时有未提交修改） | 同上；`App.tsx`、`FeedTabs.tsx`、`server/src/index.ts` 在本地工作区还叠加了地图/AI 整合改动 |

**四个重叠文件的冲突处置预案**

| 文件 | 远端 X 改动 | 本地改动 | 冲突风险评估 | 整合处置（写入计划，不执行） |
|---|---|---|---|---|
| `.env.example` | 末尾追加 X 配置块（`XDATA_API_KEY`、`TWEXAPI_KEY`、`X_PROVIDER=xdataapi`、`X_POLL_INTERVAL_MS=1800000`、`X_DATABASE_PATH` 等注释模板） | 在 Currents 段前插入 AI 精选配置块（`AI_API_KEY`、`AI_API_BASE`、`AI_MODEL`、预算/缓存/并发等 24 行模板） | 中：两处都在文件尾部区域，cherry-pick `d77c762` 可能冲突 | 保留两段配置块；X 保持 `origin/main` 的模板（尤其 `X_PROVIDER`/间隔说明），AI 保持本地块；不写入 `.env` 值，不添加 x-release 的 SocialData/X AI 变量（D1 后再定） |
| `client/src/components/FeedTabs.tsx` | 把 `Feed` 扩为 `"headlines" \| "topics" \| "x"`，增加 `FEED_ORDER`、`x` ref、X 按钮、键盘循环 | 重写为 `"headlines" \| "topics" \| "ai" \| "hot"`，增加 `ai`/`hot` ref、`aiCount`/`hotCount`、AI 精选与 AI 热点按钮、键盘循环 | **高**：两侧都重构了同一组常量和键盘逻辑，整文件冲突不可避免 | 手工合并为 5 页签：`Feed = "headlines" \| "topics" \| "x" \| "ai" \| "hot"`；保留 `x` 按钮 `id="x-tab" aria-controls="x-panel"` 与 X 文案；保留 `aiCount`/`hotCount` 计数；`FEED_ORDER` 按 D4 统一（建议 `headlines, topics, x, ai, hot`）；5 个 ref 与焦点循环完整 |
| `client/src/App.tsx` | 增加 `const XFeedPanel = lazy(() => import("./x/XFeedPanel"))`；在右栏末尾增加 `showRightPanel && <section id="x-panel" hidden={feed !== "x"}>`，内含 `ErrorBoundary` + `Suspense` + `<XFeedPanel />` | 增加 `MapEngine` lazy、地图状态/事件、`GeoCountryPanel`、`AiSelectionPanel`、`AiHotBoard`、`AiBriefingBlock` 等导入与状态；右栏加入 AI 精选/AI 热点 panel；`FeedTabs` 传 `aiCount`/`hotCount` | **高**：导入区、`Feed` 联合类型相关引用、右栏末尾 JSX 都可能冲突 | 手工合并：保留远端 `XFeedPanel` lazy 与 x-panel（含独立 ErrorBoundary/文案），保留本地地图/AI 导入、状态与 4 个 panel；x-panel 放在 AI/hot panels 之后（或按设计顺序）；`Feed` 类型从合并后的 `FeedTabs` 导入；确保 X tab 不触发任何地图状态/镜头动作 |
| `server/src/index.ts` | 导入 `./x` 的 4 个函数；`runMigrations()` 后调用 `initXModule()`；新增 `/api/x/feed`、`/api/x/status` 路由；文件末尾 `startXCollector()` | 导入 `./geo` 与 `./ai/selection`、`./ai/grouping`、`./ai/briefing`；`afterRefresh` 中调用 `kickSelectionJob()`、`kickGroupingJob()`；新增 `/api/geo/*`、`/api/ai/selection`、`/api/ai/hot`、`/api/ai/briefing/:iso` 路由 | **高**：同一 import 区、同一路由注册区、同一启动尾部均可能有相邻行冲突 | 手工合并：两套 import 全保留；`runMigrations()` → `initXModule()`（保留）与 `afterRefresh` AI 任务（保留）；X 与 geo/AI 路由 handler 各自独立并存，注意不重复 `/api/health`；末尾保留 `startXCollector()`；验证 `/api/x/status`、`/api/geo/meta`、`/api/ai/hot` 同时可用 |

**不重叠、预期无冲突的本地修改/新增（相对 origin）**

- 地图/地理：`client/src/map-engine/**`（9 个未跟踪文件）、`client/src/geo/**`（`index.ts` + `data/cities.json` + `data/countries.json`）、`client/src/globeGeoLayer.ts`、`client/src/assets/geo/ne_10m_admin_0_countries.geojson`、`server/geo/**`、`server/src/geo.ts`、`server/src/geo.test.ts`、`scripts/prepare-geo-data.mjs`。
- 前端/依赖/样式：`client/src/Globe.tsx`、`client/src/api.ts`、`client/src/theme.css`、`client/src/arrival.css`、`client/src/ai/ai.css`、`package.json`（新增 `maplibre-gl ^6.23.1`、dev `playwright-core ^1.66.1`）、`bun.lock`（+54 行）。
- AI 未提交：`client/src/ai/{AiBriefing,AiHotBoard,GeoCountryPanel}.tsx`、`server/src/ai/{briefing,briefing.test,grouping,grouping.test,iso}.ts`；依赖 `0022` 的 `ai_events`/`ai_briefings` 表与 `ai_analysis` 数据。
- 文档/验证：`docs/qa/production-audit/**`、`docs/POLYGLOBE-PRODUCTION-AUDIT.md`、`docs/qa/b2-*.png`（已随 `32ff0a3` 提交）、`scripts/qa/**`。

### 2.3 第二 worktree 脏改动（`D:\polyglobe-x-release`，新发现）

`release/x-live` 的 HEAD `3fcf728` 是 `origin/main` 的祖先（落后 3 个提交），但**工作区不干净**：24 个文件有改动，全部未提交。

| 类别 | 文件 | 说明 |
|---|---|---|
| 已跟踪修改（12） | `.env.example`、`client/src/App.tsx`、`client/src/Globe.tsx`、`client/src/desktop.css`、`client/src/theme.css`、`client/src/x/XFeedPanel.tsx`、`client/src/x/x.css`、`server/src/x/collector.ts`、`server/src/x/countries.ts`、`server/src/x/index.ts`、`server/src/x/store.ts`、`server/src/x/xdata.ts` | 关键 diff：`XFeedPanel` +408/−76；`x.css` +447/−96；`collector.ts` +616/−134；`store.ts` +607/−123；`App.tsx` +53/−5；`Globe.tsx` +18/−10；`xdata.ts` +65 |
| 未跟踪新增（12） | `client/src/globeFocus.ts`、`client/src/x/countryCentroids.ts`、`client/src/x/xGeo.ts`、`server/src/x/analysisTypes.ts`、`server/src/x/config.ts`、`server/src/x/dual.test.ts`、`server/src/x/globeFocus.test.ts`、`server/src/x/intelligence.test.ts`、`server/src/x/intelligence.ts`、`server/src/x/socialdata.ts`、`server/src/x/types.ts`、`server/src/x/xGeo.test.ts` | `socialdata.ts` 为 SocialData 备用适配器；`config.ts` 默认为 `X_PRIMARY_PROVIDER=xdataapi`、15 分钟、100/日、floor 100、SocialData $0.02/日；`intelligence.ts` 为 X AI 分析层（`x_analyses`，不覆盖原帖）；`globeFocus.ts` + `xGeo.ts` 支持按已确认事件发生地聚焦地球；`dual.test.ts`/`intelligence.test.ts` 等为对应单测 |

**与 `origin/main` 的冲突关系**：`3fcf728..origin/main` 改了 10 个文件；该脏工作区与其中 **5 个文件直接重叠**：`.env.example`、`client/src/x/XFeedPanel.tsx`、`server/src/x/collector.ts`、`server/src/x/index.ts`、`server/src/x/store.ts`；且 `origin/main` 新增的 `postAdapter.ts`、`twexCollector.ts` 是该工作区没有的后续生产代码。与本地 `D:\polyglobe` 的脏改动也有 3 个重叠文件：`client/src/App.tsx`、`client/src/Globe.tsx`、`client/src/theme.css`。

**含义**：
- 之前审计报告说“生产 X 是 TwexAPI、`origin/main` 未发现 SocialData”仍然成立；但**本地另有一份 XDataAPI + SocialData 双供应商 / X Intelligence / 自动聚焦地球的未提交实现**，不能误以为它已上线或已整合，也不能在清理时当成垃圾丢弃。
- 这份 WIP 的默认值（15 分钟、100/日、floor 100）与生产 `b9aa00a` 的 TwexAPI（30 分钟、9000/日、floor 2000）**直接冲突**；且 `globeFocus` 触发自动移动地球，与最新产品约束“禁止 X 自动移动地球或自动叠加事件标记”冲突。
- **计划**：先原样备份（不修改、不提交）；B0 首个候选不并入此 WIP；B3 再决定是取其 SocialData 适配器/X Intelligence 部分能力，还是废弃/重写，并单独解决冲突与产品约束。

### 2.4 未跟踪文件与体量清单（本地 `D:\polyglobe`）

| 类别 | 路径/规模 | B0 处理建议 |
|---|---|---|
| 地图引擎源码 | `client/src/map-engine/`：9 个文件，160,291 字节（~0.15 MB） | **必须纳入版本管理**；独立提交 |
| 地图数据/行政区 | `client/src/assets/geo/ne_10m_admin_0_countries.geojson` 13,287,234 字节（12.67 MB）；`client/src/geo/` 3 个文件 1.03 MB（`index.ts`、`data/cities.json`、`data/countries.json`）；`client/src/globeGeoLayer.ts` 20,892 字节；`server/geo/` 252 个文件 6,084,797 字节（5.80 MB，含 251 个 `admin1/*.json` + `countries.json`）；`server/src/geo.ts`、`server/src/geo.test.ts`；`scripts/prepare-geo-data.mjs` | **必须纳入版本管理**；合计约 20.5 MB；单文件最大 13.3 MB，低于 GitHub 100 MB 硬限制，不需要 Git LFS；与代码分开提交便于审查 |
| AI 未提交代码 | `client/src/ai/` 未跟踪 3 个组件（`AiBriefing.tsx`、`AiHotBoard.tsx`、`GeoCountryPanel.tsx`）+ 已跟踪组件/`ai.css` 修改；`server/src/ai/` 未跟踪 5 个文件（`briefing.ts`、`briefing.test.ts`、`grouping.ts`、`grouping.test.ts`、`iso.ts`） | 随 AI 批次提交；标注 B4 未收尾（`/api/ai/briefing/JPN` 尚未有真实分析数据），不得宣称已完成生产验收 |
| QA 脚本 | `scripts/qa/` 43 个文件 280,469 字节（~0.27 MB）；含 `e2e-map-engine.mjs`、`e2e-p1.mjs`、`smoke-map.mjs`、`smoke-dist-map.mjs`、`record-map-demo.mjs`、`ai-selection-smoke.ts`、`shot-ai.mjs`、`x-validation/*`、以及大量调试脚本（debug-*.mjs、perf-geo 等） | 只提交核心 E2E/冒烟/审计脚本；调试脚本不进入 release 分支 |
| QA 证据（二进制为主） | `docs/qa/` 174 个文件 105,972,889 字节（101.06 MB）：其中 `docs/qa/map-engine/` 32 文件 62.18 MB（含 38.85 MB `polyglobe-dual-engine-demo.webm`）、`docs/qa/production-audit/` 66 文件 22.35 MB、X 归档/截图等 | 默认不提交到 release 代码分支（D3）；保留本地/独立归档；若用户要求入库则单独 docs 提交 |
| 文档 | `docs/POLYGLOBE-PRODUCTION-AUDIT.md`、`docs/POLYGLOBE-双引擎地图升级报告.md`、`docs/POLYGLOBE-AI-精选层审计.md`、`docs/POLYGLOBE-X-*.md`、`docs/qa/b0-release-baseline/` 等 | 选择当前有效报告与本计划/证据索引提交；过期 X 报告明确标注历史或更新 |
| 需确认不入库 | `.env`（已由 `.gitignore:3` 忽略）、`data/`、`client/dist/`、`node_modules/`、`*.log` | 严禁 `git add -f` 强制加入；备份时与 Git 提交分开 |

> 说明：`docs/qa` 中大量 `.log` 已被 `.gitignore` 的 `*.log` 忽略；`git ls-files --others --exclude-standard` 未统计它们。工作区存在 LF→CRLF 提示（`bun.lock`、`App.tsx` 相关等），提交前应检查 diff，避免行尾符造成整文件改动噪声。

### 2.5 数据库迁移影响

| 项 | 只读检查结果 |
|---|---|
| 现有迁移 | `origin/main` 与本地 `HEAD` 均包含 `drizzle/0001_initial.sql` ~ `0021_translation_usage.sql` + `meta/_journal.json`；两侧对已有迁移无任何改动 |
| 本地新增迁移 | 仅 `drizzle/0022_ai_intel.sql`（`git diff --name-status origin/main HEAD -- drizzle` 输出 `A drizzle/0022_ai_intel.sql`） |
| 迁移执行机制 | `server/src/db.ts:25-67`：启动时 `runMigrations()` 读取 `drizzle/` 下符合 `^\d{4}_.*\.sql$` 的文件，按文件名排序；已应用文件名存入 `__drizzle_migrations.hash`；每个迁移 `BEGIN` → 执行 → 记录 → `COMMIT`，失败 `ROLLBACK` 并抛出。 |
| 0022 内容 | 7 张新表：`ai_calls`、`ai_cache`、`ai_analyses`、`ai_events`、`ai_briefings`、`ai_budgets`、`ai_circuit`；附带索引；`INSERT OR IGNORE INTO ai_budgets ('global', 2, 20, 200)`；全部 `CREATE TABLE IF NOT EXISTS`，**无 ALTER/DROP/UPDATE 既有新闻表**，是加法迁移。 |
| 冲突/顺序 | `origin/main` 没有新增迁移，x-release 工作区也没有改 `drizzle/`；文件名 `0022` 唯一，无编号冲突；合并候选启动时只需应用 0022。 |
| X 独立库 | `origin/main:server/src/x/store.ts`：默认 `X_DATABASE_PATH`，否则与主库同目录的 `x.db`；`new Database(filePath)`、`mkdirSync`；X 表（`x_meta/x_accounts/x_posts/x_ledger/x_holds/x_runs`）由 X 模块自己建表，不经过 drizzle；0022 不触碰 `x.db`。 |
| 当前 AI 存储落点 | **需要明确**：本地 AI 代码通过 `server/src/index.ts` 的 `sqliteDb`（来自 `server/src/db.ts`，即主库 `app.db`）读写 `ai_*` 表；`server/src/ai/selection.ts:281`、`grouping.ts:682` 也是 `deps.sqlite ?? sqliteDb`。**当前没有独立 `ai.db` 文件**；只有逻辑上独立的 `ai_*` 表，且不写新闻 `publications`/`vf_*` 表。 |
| x-release 未来影响（B3） | 若将来并入 x-release 脏改动：`server/src/x/intelligence.ts` 注释称单独在 `x_analyses` 保存 AI 层（应位于 x.db），需审查其 X 库建表/迁移兼容性及与生产 x.db 的兼容；B0 不触碰。 |
| 生产迁移风险 | `app.db` 启动自动迁移不可回退（无 down migration），但 0022 只新增表；旧版代码 `b9aa00a` 可以忽略这些新增表正常启动。上线前必须备份 `app.db` 与 `x.db`、在预生产使用生产备份副本演练迁移与回滚；SQLite WAL 模式下需使用 `.backup`/停写快照，避免直接拷主文件导致不一致。 |

### 2.6 部署与 Railway 现状（只读）

- 仓库中**没有 `.github/` 目录**（无 GitHub Actions/CI 工作流），**没有 `railway.toml`/`railway.json`/`nixpacks.toml`/`Procfile`**；根目录部署文件为 `Dockerfile`、`docker-compose.yml`、`render.yaml`、`start.bat`。
- `Dockerfile`：两阶段构建（`oven/bun:1` 构建 `bun run build` → `oven/bun:1-slim` 运行 `bun server/src/index.ts`）；`COPY . .` 构建前端；`COPY .env.example ./`；数据持久化依赖平台 Volume 挂到 `/app/data`（注释说明 Railway 不支持 Docker `VOLUME` 指令）；无 Railway 部署分支/审批配置。
- 生产自动更新事实：审计期间 2026-12-23 23:14 左右 `origin/main` 被外部推送到 `b9aa00a`，23:39 生产 `/api/health` 已变为 `b9aa00a`，说明 Railway 生产服务当前与 `main` 存在自动部署联动（或至少外部推送可触发生产更新）。仓库内无法查看 Railway 服务设置、部署历史、Volume/备份与环境变量。
- 当前生产基线（`docs/qa/production-audit/prod/`）：`build=b9aa00a`（`health-latest.json`）、`/assets/index-C4PIr2xU.js` 444,141 字符、`/assets/index-B4bi4sQL.css`、`/assets/Globe-CftzQeC9.js`；bundle 扫描 maplibre/MapEngine/AI 精选/AiHotBoard/`/api/ai/` 为 0，`X 动态`/`热点发现` 存在；`/api/geo/meta`、`/api/ai/*` 返回 200 HTML SPA fallback；X 状态 `provider:"twexapi"`、30 分钟、`dailyCap:9000`、`balanceFloor:2000`、`balance:17865`、`dailySpent:600`（23:39 时点）。
- 本轮不读取/不修改 `.env` 内容与 API Key；不调用 Railway API，不访问 Railway 控制台。

---

## 3. Git 整合计划（B0 实施草案，待逐项授权后执行）

### 3.1 方案比较与选择

| 方案 | 做法 | 评估 | 结论 |
|---|---|---|---|
| A | 在 `D:\polyglobe` 直接 `git merge origin/main` 或反之 | 会直接碰撞两个脏工作区 + 4 个共享文件 + 大量未跟踪文件；`git add -A` 风险高；可能把 x-release WIP 或审计证据混入；容易覆盖用户修改 | **禁止** |
| B | 以本地 `main` `32ff0a3` 为基线，把 `origin/main` 的 5 个 X 提交 rebase/cherry-pick 过来 | 可保留 AI 历史，但会改写生产已上线 X 的提交基线；本地工作区大量未跟踪文件未隔离；仍需解决 4 文件冲突；与“保护当前生产 b9aa00a”方向相反 | **不推荐** |
| **C（推荐）** | 以 `origin/main` @ `b9aa00a` 为基线，新建隔离 worktree + `release/preprod-b0`；cherry-pick 本地 AI 3 个提交；按批次搬运地图/行政区/AI 未提交文件；手工解决 4 文件冲突；排除 x-release WIP；全量验证后打 preprod tag | 保留生产 X 提交历史与已上线行为；不改动本地两个脏工作区；每个提交可审查/可回滚；冲突面最小且已知 | **采用** |
| D | 在 C 基础上同时并入 `D:\polyglobe-x-release` 的 24 项 WIP（SocialData/X Intelligence/globeFocus） | 额外 5 个与 `b9aa00a` 重叠的 X 文件冲突 + 3 个与本地重叠的 App/Globe/theme 冲突；涉及供应商/预算政策（15 分钟/100/日 vs 生产 30 分钟/9000/日）与“X 禁止自动移动地球”产品冲突；范围与风险显著扩大 | **推迟至 B3，需单独授权（D1）** |

### 3.2 实施前置条件与授权门

| 门 | 内容 | 需谁授权/执行 |
|---|---|---|
| **G0** | 审核本计划，确认 D1–D5 | 你（用户） |
| **G1** | 备份本地两个脏工作区与所有 refs；保护生产 `b9aa00a`；在 Railway/GitHub 冻结 `main` 自动上生产 | 你/授权运维操作控制台；我仅在授权后执行本地备份与后续 Git 操作 |
| **G2** | 在 `D:\polyglobe-release` 建立 `release/preprod-b0` 并完成整合、冲突解决、本地验证（**不推送**） | 我执行，逐批汇报 diff 与测试结果 |
| **G3** | 本地候选验收通过后，授权推送 `release/preprod-b0`（不推 `main`）并进入 B1/预生产 | 你逐项授权 |

### 3.3 步骤 0：备份与保护（尚未执行）

1. **生产状态固化（只读记录 + 备份，待授权）**：
   - 记录 `/api/health`（`build=b9aa00a`）、首页 HTML 与 assets 哈希（`index-C4PIr2xU.js` 等）、当前 Railway deployment ID/时间（由你在 Railway 控制台记录）。
   - 备份生产 `app.db`、`x.db`（Railway Volume `/app/data` 快照或 SQLite `.backup`），并在独立目录验证可恢复；不修改生产数据库。
2. **本地全量备份（待授权；纯备份，不改工作区）**：
   - 创建 `D:\polyglobe-backups\20261223-b0\`。
   - 用 `git bundle create ... --all` 保存全部 refs/提交（注意 bundle 不含未提交和未跟踪文件）。
   - 保存 `D:\polyglobe` 的 `git diff HEAD > local-main-working.patch` 与 `git ls-files --others --exclude-standard` 清单，并复制未跟踪的代码/地理/文档文件（排除 `.env`、`data/`、`node_modules/`、`client/dist/`、`*.log` 或单独隔离保存 `.env`）；打包校验哈希。
   - 保存 `D:\polyglobe-x-release` 的 `git diff` patch、未跟踪的 12 个文件与 `.env.example` 等全部 24 项改动（排除 `.env`/运行时数据），并记录 `release/x-live` HEAD `3fcf728`；确保 WIP 不丢失。
   - 备份完成后核对文件数/校验和，确认 `D:\polyglobe` 与 `D:\polyglobe-x-release` 原工作区未被修改。
3. **备份标签/归档分支（待授权后本地创建，不推送）**：
   - `prod-baseline/b9aa00a` → `b9aa00a`（生产基线）
   - `archive/local-main-32ff0a3` → `32ff0a3`
   - `archive/x-live-3fcf728` → `3fcf728`
   - 若需要把 x-release 24 项 WIP 变成可保存的提交：只有在明确授权后才在 x-release worktree 操作，目标分支建议 `wip/x-intelligence-20261223`，不要碰 `release/preprod-b0`，不得 push。

### 3.4 步骤 1：创建隔离候选 worktree（待授权执行）

目标：不触碰 `D:\polyglobe` 与 `D:\polyglobe-x-release` 的脏工作区。

```powershell
# 仅计划示例，本轮未执行
git -C D:\polyglobe worktree add D:\polyglobe-release -b release/preprod-b0 origin/main
```

- 起点确认为 `b9aa00a`（若届时 `origin/main` 又发生外部推送，先停下来报告，不自动切换基线）。
- `D:\polyglobe-release` 应保持干净后再开始 cherry-pick。

### 3.5 步骤 2：重放本地 AI 提交（按顺序 cherry-pick，待 G2 授权）

| 顺序 | 操作 | 预期冲突 | 处理 |
|---|---|---|---|
| 1 | `git cherry-pick c636c94` | 无（仅 AI 架构文档） | 直接保留 |
| 2 | `git cherry-pick d77c762` | 可能 `.env.example` 冲突 | 保留 X 模板块 + AI 模板块；保留 `drizzle/0022_ai_intel.sql`、`THIRD-PARTY-NOTICES.md`、`server/src/ai/*` |
| 3 | `git cherry-pick 32ff0a3` | 高概率 `client/src/App.tsx`、`client/src/components/FeedTabs.tsx`、`server/src/index.ts` | 按 2.2 节矩阵手工合并；保留 X `XFeedPanel`/x 路由/`startXCollector` 与本地 AI 逻辑；合并后立即跑相应单测/构建 |

> 注意：`32ff0a3` 带有 2 张 `docs/qa/b2-*.png`（约 1.8 MB），cherry-pick 会一并带入；若严格执行 D3，可在 cherry-pick 后单独评估是否保留，但默认不为此改动原提交内容，先原样保留以保持 AI 提交可追溯。

### 3.6 步骤 3：搬运本地工作区未提交内容（分批显式提交）

**原则**：只从 `D:\polyglobe` 复制/应用到 `D:\polyglobe-release`，绝不 `git add -A`；每批提交前 `git status --short`、`git diff --cached --stat` 人工核对；不提交 `.env`、`data/`、`client/dist/`、`node_modules/`、日志。

| 批次 | 建议提交信息 | 文件清单（相对路径） | 说明 |
|---|---|---|---|
| **M1 地图与行政区核心** | `feat(map): add dual-engine map, geo data and admin1 assets` | `client/src/map-engine/**`（9 文件）、`client/src/geo/**`（3 文件）、`client/src/globeGeoLayer.ts`、`client/src/assets/geo/ne_10m_admin_0_countries.geojson`、`server/geo/**`（252 文件）、`server/src/geo.ts`、`server/src/geo.test.ts`、`scripts/prepare-geo-data.mjs` | **地图文件、行政区数据全部纳入版本管理**；约 20.5 MB；不含调试脚本与 QA 截图 |
| **M2 AI B3/B4 未提交代码** | `feat(ai): add grouping, hot board and country briefing WIP` | `server/src/ai/briefing.ts`、`briefing.test.ts`、`grouping.ts`、`grouping.test.ts`、`iso.ts`；`client/src/ai/AiBriefing.tsx`、`AiHotBoard.tsx`、`GeoCountryPanel.tsx`；`client/src/ai/ai.css`（工作区修改） | 标注为 B4 未收尾；`grouping`/`briefing` 依赖 `0022` 的 `ai_events`/`ai_briefings`；合并后跑 AI 单测与真实数据 smoke |
| **M3 应用整合** | `feat(map,ai): integrate map engine and AI panels with X feed` | `client/src/App.tsx`、`client/src/components/FeedTabs.tsx`、`client/src/Globe.tsx`、`client/src/api.ts`、`client/src/theme.css`、`client/src/arrival.css`、`server/src/index.ts`、`package.json`、`bun.lock` | 三个高风险共享文件在此手工合并（2.2 节）；`package.json`/`bun.lock` 需 `bun install --frozen-lockfile` 校验；保留 X `XFeedPanel` 与 x 路由，保持地图/AI/X 状态隔离；X tab 不触发地图镜头 |
| **M4 QA 自动化（可选）** | `test(qa): add map/AI e2e and smoke scripts` | `scripts/qa/e2e-map-engine.mjs`、`scripts/qa/e2e-p1.mjs`、`scripts/qa/smoke-map.mjs`、`scripts/qa/smoke-dist-map.mjs`、`scripts/qa/record-map-demo.mjs`、`scripts/qa/ai-selection-smoke.ts`、`scripts/qa/shot-ai.mjs`（以及 B0 需要的审计脚本如团队决定纳入） | 调试脚本（`debug-*.mjs`、`perf-geo.mjs`、临时 probe 等）保持未跟踪；`scripts/qa/x-validation` 属 X 线 WIP，默认不纳入 |
| **M5 文档** | `docs: add production audit and B0 release baseline plan` | `docs/POLYGLOBE-PRODUCTION-AUDIT.md`、`docs/POLYGLOBE-B0-RELEASE-BASELINE-PLAN.md`、`docs/qa/b0-release-baseline/**`（仅文本证据）、必要的报告 Markdown；二进制 QA 证据按 D3 决策处理 | 不把 101 MB `docs/qa` 默认全量入库；过期 X 报告更新/标注历史 |

> 若 D3 选择把全部 QA 证据入库：单独增加 M6（`docs(qa): archive map/AI audit evidence`），先检查最大文件与 `.gitignore`，并接受仓库/Docker 上下文体积增加；不得与代码提交混在一起。

### 3.7 冲突解决与验证操作要求（实施时执行）

1. **禁止**：`git reset --hard`、`git clean -fd`、`git checkout` 覆盖用户修改、`git add -A`、自动提交/自动推送/自动部署；所有操作先在 `D:\polyglobe-release` 进行，保留两个原工作区不变。
2. **共享文件合并顺序**：先读 `origin/main` 的 X 实现与本地完整文件，逐块合并（不用 `--ours`/`--theirs` 整文件覆盖）；将冲突解决结果与原两版分别 `git diff` 审查；`FeedTabs` 单独跑键盘/ARIA 单测；`App` 用页面验证五个 tab；`server/src/index.ts` 用 API 探针验证三套接口。
3. **迁移验证**：
   - 新空库启动：确认 `0001..0022` 全部应用、`__drizzle_migrations` 记录 `0022_ai_intel.sql`。
   - 用生产 `app.db` 的**备份副本**（只读来源，不动生产）在临时目录启动：确认已应用 `0001..0021`、只追加 `0022`、`PRAGMA integrity_check` 正常；确认 `x.db` 副本不被 0022 修改。
   - 重启一次确认迁移幂等（不重复执行）；随后验证旧代码 `b9aa00a` 能在含 `ai_*` 表的库上启动（回滚兼容）。
4. **验证命令（候选构建时执行，当前未执行）**：
   - `bun install --frozen-lockfile`
   - `bun test`（仓库脚本：`bun test --preload ./server/src/test-preload.ts server/src`；记录总数/失败数；既有基线提及 683 测试 680 通过/3 环境失败，需如实记录当前结果）
   - 类型检查：`bunx tsc -p server/tsconfig.json --noEmit` 与 `bunx tsc -p client/tsconfig.json --noEmit`
   - 构建：`bun run build`，检查产物包含 MapEngine/maplibre chunk 且客户端无服务端密钥
   - 服务冒烟：本地启动 `bun run start`（使用独立临时 `DATABASE_PATH`/`X_DATABASE_PATH`，`ENTRY_REFRESH=off`、`X_COLLECTION_ENABLED=false`），探测 `/api/health`、`/api/geo/meta`、`/api/geo/admin1/JPN`、`/api/ai/hot?limit=1`、`/api/ai/selection?limit=1`、`/api/x/status`、`/api/x/feed?limit=1`，确认均为预期 JSON（AI 在无 key 时 `available:false`，X 在关闭采集时状态明确，不报错）
   - 浏览器回归：五 tab 切换、地图国家进入/返回、X 面板打开不移动地球、AI 热点展示、新闻列表正常；记录控制台无未捕获错误
   - 地图/行政区文件已被跟踪：`git ls-files client/src/map-engine server/geo client/src/geo client/src/assets/geo` 非空且完整
   - 候选记录：生成 `release/preprod-b0` 的 `git log --oneline origin/main..release/preprod-b0`、`git diff --stat origin/main..release/preprod-b0`、测试日志与证据清单，打候选 tag `preprod-b0-rc1`（不推送，待 G3 授权）。

### 3.8 候选完成定义（B0 退出门槛）

- [ ] 所有地图源码、地图数据、行政区数据已纳入 `release/preprod-b0` 版本管理，无遗漏。
- [ ] 本地 AI 提交与未提交 AI/地图代码全部进入候选；生产 X（`b9aa00a`）完整保留且 X/AI/地图三套数据边界通过验证。
- [ ] 四个重叠文件合并完成，无整文件覆盖；`D:\polyglobe` 与 `D:\polyglobe-x-release` 原工作区未被改动。
- [ ] 全量单测、类型检查、完整构建、本地冒烟结果如实记录；`0022` 迁移在空库与生产备份副本均验证通过。
- [ ] `D:\polyglobe-x-release` 的 24 项 WIP 已备份并记录归档位置，未丢失、未误并入。
- [ ] 生产 `b9aa00a` 状态已固化且生产未被本次工作改变；Railway/GitHub 生产保护动作已完成（由授权人确认）或明确记录为阻塞项。
- [ ] 产出的候选 commit/tag、文件清单、验证日志可审查，等待 G3 授权后再推送/部署预生产。

---

## 4. 部署保护方案（Railway / GitHub / 生产基线）

> 说明：我无法读取或修改 Railway/GitHub 控制台，以下为待你或授权运维执行的操作方案；本轮未执行任何控制台或 API 操作。

### 4.1 当前问题与目标状态

| 控制项 | 当前状态 | 目标状态 |
|---|---|---|
| 生产部署触发 | `main` 与 Railway 生产存在自动部署联动（审计期间外部推送后自动从 `892b7b0` 变为 `b9aa00a`）；无 `railway.toml` | 生产只接受经审批的发布；`main`/开发分支推送不触发生产部署 |
| GitHub 分支保护 | 仓库无 `.github/` 工作流；无法从本地确认 GitHub 分支保护设置 | 保护 `main`、`production`、`release/*`；禁止直接推送/强推；PR 必须通过 CI 后由发布负责人合并 |
| CI 质量门 | 无 GitHub Actions/CI 配置 | 新增 CI：冻结安装、全量单测、client/server 类型检查、生产构建；候选分支/PR 必须通过 |
| 预生产环境 | 未从仓库确认；目前只有生产观测证据 | Railway 独立 preprod service/environment，独立 Volume/数据库/低额密钥，与生产隔离 |
| 生产基线保护与回滚 | 无正式基线标签/备份记录；生产 Volume 备份未验证 | 固化 `b9aa00a` + 资产哈希 + 数据库备份；记录 Railway 回滚部署与恢复步骤并演练 |

### 4.2 立即保护当前生产 `b9aa00a`（待授权/由你操作）

1. **只读核对**（现在即可，不改生产）：
   - `GET https://polyglobe.up.railway.app/api/health` → 期望 `build:"b9aa00a"`；记录时间。
   - 记录首页 HTML 引用的资源：`/assets/index-C4PIr2xU.js`、`/assets/index-B4bi4sQL.css`、`/assets/Globe-CftzQeC9.js`（与 `docs/qa/production-audit/prod/` 快照一致）。
   - 记录 Railway 当前生产 deployment ID/时间（你在控制台读取）；不要修改 env/API Key。
2. **数据库备份**：由授权运维从 Railway Volume 备份 `/app/data/app.db` 与 `/app/data/x.db`（使用 SQLite `.backup` 或 Railway Volume 快照；保留原始备份与校验值）；在临时目录验证打开与完整性检查，不改动生产库。在此之前不要做任何生产迁移/重启变更。
3. **本地基线标记**（G1 授权后）：创建本地 tag `prod-baseline/b9aa00a`；记录到 B0 证据目录（不自动推送 tag，除非另行授权）。
4. **暂停发布**：在你的 Railway/GitHub 侧临时冻结变更：不再向 `main` 直接推送；已开始的自动部署若正在运行，等待其结束并确认生产 `/api/health` 不再变化；如出现新的外部推送自动部署，立即记录并暂停后续整合，直到有明确负责人。

### 4.3 停止 `main` 自动上生产（Railway/GitHub 控制台方案，待你执行）

优先方案（保留 `main` 作为集成分支，生产只跟受保护分支）：

1. **GitHub**：
   - 新建受保护分支 `production`（指向 `b9aa00a`）；如组织/仓库策略允许，也可使用受保护 tag/release（Railway 支持按 branch 部署时优先 branch）。
   - 在 Settings → Branches / Rules 中保护 `main`、`production`、`release/*`：
     - 禁止 force push、限制直接 push（必须 PR）；
     - 要求至少 1 次 review（如可）；
     - 在 CI 工作流添加后，把 CI 状态检查设为必需（初期没有 CI 时至少要求人工 review，不启用 auto-merge）。
   - 不把本地 `main`（`32ff0a3` 分叉线）直接推到远端 `main`。
2. **Railway**：
   - 打开 Production 服务 → Settings → Source：将部署分支从 `main` 改为 `production`（或你的受保护发布分支）；如界面提供 “Auto Deploy / 自动部署” 开关，建议关闭或设为仅在 `production` 更新时手动触发；若提供 “Wait for CI” 则启用。
   - 检查是否有 GitHub App 触发的自动部署仍在监听 `main`；确认向 `main` 测试推送（由你执行的小提交或仅查看设置）不会触发生产部署。
   - 备选方案（若 Railway 当前套餐/集成不支持分支或手动审批）：关闭该服务的 GitHub 自动部署，改为授权运维在审批后用 Railway CLI/UI 手动 Deploy；每次部署前核对 commit SHA 与 CI 结果。
3. **验证生产保护**：
   - 记录 Railway 设置截图/时间（由你或授权人保存）；
   - 验证 `main` 新提交（如有测试提交）不改变生产 `/api/health`/assets 哈希；
   - 验证 `production` 分支更新才触发生产（在真正发布前不做真实生产更新；可通过只读记录说明）。

### 4.4 增加 CI 质量门（B0 实施时在候选分支新增，待授权）

建议新增 `.github/workflows/ci.yml`（本轮未创建；需在 B0 代码提交时经授权加入）：

- 触发：PR 到 `main` / `release/*`、push 到 `release/*`（不触发生产部署）。
- 步骤：`bun install --frozen-lockfile` → `bun test` → `bunx tsc -p server/tsconfig.json --noEmit` → `bunx tsc -p client/tsconfig.json --noEmit` → `bun run build`；可加 `scripts/qa/smoke-map.mjs` 或最小 API smoke（不上传任何密钥，不调用外部付费 API）。
- 分支保护将 CI 设为必需检查；CI 结果与 commit SHA 一并归档到 `docs/qa/b0-release-baseline/` 或 Release 记录。
- 注意：`bun test` 目前包含 X 模块测试；合并后需确保 `server/src/x/*.test.ts` 与本地 AI 测试总集能一起运行。

### 4.5 Railway 独立预生产环境（B4 使用，待授权）

- 在 Railway 新建独立 Environment/Service（建议命名 `polyglobe-preprod`），连接 `release/preprod-b0` 分支（或候选 tag），**不要**复用生产服务/Volume。
- 独立配置：
  - 独立 Volume 挂载 `/app/data`；
  - `DATABASE_PATH=/app/data/app.db`、`X_DATABASE_PATH=/app/data/x.db`（与生产分离的数据库文件）；
  - `X_COLLECTION_ENABLED=false`（B4 初期关闭真实 X 采集，避免预算消耗；需要验证预算逻辑时使用低额度/独立测试 Key，经授权）；
  - AI 使用测试/低预算配额或不配 AI Key（验证 `available:false` 降级）；绝不复制生产真实 Key 到日志或仓库；
  - 健康检查路径 `/api/health`；部署方式为手动或在 `release/*` 通过 CI 后触发；
  - 预生产域名与生产域名分离，明确标记为预生产。
- 预生产验收通过前不切换生产；不部署本地 `main`/不推送 `main`。

### 4.6 备份、恢复与回滚演练（B0/B4）

| 场景 | 操作 | 验证 |
|---|---|---|
| 迁移前备份 | 备份生产/预生产 `app.db` 与 `x.db`；记录大小/SHA256；SQLite 用 `.backup` 或停写快照（WAL 需包含 `-wal`/`-shm` 或用 SQLite 备份 API） | 临时目录打开备份通过 `PRAGMA integrity_check`；表数量/关键表行数核对 |
| 0022 迁移演练 | 在预生产/临时目录用 `app.db` 备份副本启动候选；确认 `0022_ai_intel.sql` 应用成功且重复启动幂等 | `__drizzle_migrations` 包含 0022；`ai_*` 7 表存在；新闻表不变；`x.db` 不被修改 |
| 回滚代码 | 若预生产失败：回退到 `b9aa00a` 镜像/Railway 上一 deployment；保留数据库（0022 只增表，旧代码忽略）；检查 `/api/health`、`/api/x/status`、首页与 X 面板 | 旧版本正常启动；无数据损坏；`x.db` 正常 |
| 数据恢复 | 如迁移/升级造成数据库损坏：停服务 → 用备份恢复 `app.db`/`x.db` → 启动旧版本 → 验证完整性 | 回滚后接口与页面恢复正常；记录原因/时间线；不做破坏性删除 |
| 生产回滚触发条件 | 健康检查失败、白屏/黑屏、地图/AI/X 接口 5xx、预算异常、数据错误 | 由发布负责人按 runbook 执行，回滚到 `b9aa00a` deployment |

### 4.7 B0 期间的变更纪律

- **不做**：新动画、新地图功能、新 AI 功能、地图数据源切换（Esri/OpenFreeMap/AWS 保持现状）、生产 Railway 设置变更（除本计划第 4.2/4.3 明确由你/授权运维执行的保护动作）、生产 DB 迁移/删除、API Key 修改、推送 `main`。
- **只做**：只读检查、备份、纯 Git 整合、在隔离 worktree/预生产验证；每一步有 commit/测试记录；阶段 B 的 AUD-03/04/16 等安全修复从 B1 再单独开始，不与 B0 混在一起改。

---

## 5. 风险与缓解

| 风险 | 触发场景 | 影响 | 缓解 |
|---|---|---|---|
| 脏工作区改动丢失 | 直接 reset/checkout/clean 或清理 worktree | 地图/AI/X Intelligence 数月工作丢失 | 3.3 节全量备份（bundle + patch + 未跟踪文件副本）；保留两个原 worktree；不执行破坏性 Git 命令 |
| 误把 x-release WIP 并入或覆盖生产 X | 合并/搬运 `server/src/x/*`、`client/src/x/*` | 生产 TwexAPI 采集/预算被旧 15 分钟/100 日/SocialData 配置覆盖；引入自动移动地球违背产品约束 | D1 默认排除；单独备份；B3 决策后单独 rebase/冲突解决；不在 B0 改动 `server/src/x` |
| 共享文件冲突解决错误 | `App.tsx`/`FeedTabs.tsx`/`server/src/index.ts` 手工合并遗漏 | X 面板消失、AI/地图路由 404、tab 键盘异常 | 按 2.2 节逐文件检查清单；合并后跑构建/API/浏览器冒烟；检查 `git diff` 与 origin X 差异 |
| 迁移在真实生产库失败 | 直接连生产 DB 启动新代码 | 启动失败影响旧版站点 | 只先在临时/预生产备份副本验证；0022 为加法表；生产上线前 B4 再做备份/恢复/回滚演练 |
| 地图数据/文件漏提交 | 只提交 `map-engine` 忘记 `server/geo` 或 assets | 预生产地图接口 404/无行政区/无地球国家层 | M1 显式文件清单；验收项 `git ls-files` 核对；本地 dist 冒烟 |
| QA 证据入库导致体积/构建变慢 | 全部 `docs/qa` 101 MB 入库 | clone/构建上下文变大 | D3 默认排除二进制证据；仅提交文本报告；如需入库单独提交并评审 |
| 自动部署再次发生 | 有人（或外部自动化）向 `main` 推送 | 生产在未审批情况下变更 | G1 先执行 4.2/4.3 保护；冻结期间监控 `/api/health`；发现变化立即停止并记录 |
| 行尾符/大文件/密钥混入 | Windows 工作区 CRLF、`bun.lock` 等 | 无意义 diff、泄露风险 | 提交前 `git diff --check`/`--stat`；不 `git add -A`；`.env` 忽略且不复制到仓库；只添加明确文件清单 |

---

## 6. 本轮只读执行记录与证据索引

### 6.1 本轮做了什么

- 只读检查了：Git 分支/提交/共同祖先/worktree/状态；`origin/main` 与 `3fcf728..origin/main` 差异；本地已跟踪/未跟踪文件及体量；`D:\polyglobe-x-release` 24 项脏改动；drizzle 迁移列表与 `0022_ai_intel.sql`；AI/X 数据库连接代码；`.github`/Dockerfile/Railway 相关配置与只读生产审计快照。
- 新增文档（不属于业务代码）：`docs/POLYGLOBE-B0-RELEASE-BASELINE-PLAN.md`、`docs/qa/b0-release-baseline/README.md` 及 6 个只读证据文件。
- **没有执行**：`git merge`/`rebase`/`cherry-pick`/`commit`/`push`/`reset`/`clean`/`checkout`/`worktree add`/`tag`；没有修改 `D:\polyglobe` 或 `D:\polyglobe-x-release` 中任何已跟踪文件；没有修改 `D:\polyglobe-x-release` 任何文件；没有访问 Railway/GitHub 控制台或 API；没有修改生产数据库/API Key。

### 6.2 证据文件（`docs/qa/b0-release-baseline/`）

| 文件 | 内容 |
|---|---|
| `git-topology.txt` | `origin/main`/`release/x-live` ls-remote、branch -vv、worktree list、merge-base `56192c6`、ahead/behind、commit graph、本地/远端唯一提交、状态计数（快照：10 modified、486 untracked、0 staged） |
| `local-worktree-inventory.txt` | 本地工作区 tracked diff numstat、未跟踪分类/大小、关键路径清单、目录体量 |
| `local-untracked-files.txt` | 本地全部未跟踪文件路径（排除忽略项，`core.quotepath=false` 可读中文路径） |
| `x-release-worktree-inventory.txt` | `D:\polyglobe-x-release` HEAD/status、12 modified + 12 untracked、diff numstat、`3fcf728..origin/main` 10 文件变化、5 个重叠文件、与本地脏改动 3 个重叠 |
| `migration-impact.txt` | `origin/main`/本地 drizzle 文件、差异、0022 表/索引/默认行、AI 使用 `sqliteDb`、X 独立 `x.db` 连接说明 |
| `deployment-config-scan.txt` | 根目录部署文件、`.github` 不存在、railway.toml 等不存在、Dockerfile 内容、生产健康/资产扫描快照（`b9aa00a`） |

### 6.3 下一步：等待你的审核与授权

请先审阅本计划，特别是第 1.2 节的 **D1–D5** 与第 4.2/4.3 节的生产保护方案。确认后，建议按以下顺序逐项授权：

1. **G1a**：批准本地备份方案（备份 `D:\polyglobe` 与 `D:\polyglobe-x-release`，不改工作区）；
2. **G1b**：你/授权运维在 Railway/GitHub 落实生产 `b9aa00a` 保护与停止 `main` 自动部署；
3. **G2**：授权我在 `D:\polyglobe-release` 创建 `release/preprod-b0` 并按本计划实施整合（本地提交，不推送）；
4. **G3**：本地验证通过后，再逐项授权推送 `release/preprod-b0` 与进入 B1/B4 预生产。

> 在 G1/G2 授权之前，本轮到此为止：只读检查完成，计划待审，没有发生任何合并、提交、推送或 Railway 操作。