# POLYGLOBE 专业级生产化审计与优化报告

**阶段 A · 只读审计（未修改业务代码）**

| 项目 | 内容 |
|---|---|
| 审计基准时间 | 2026-12-23 23:10–23:45（CST，UTC+8） |
| 审计对象 | 本地工作区 `D:\polyglobe`（`main`）、GitHub `origin/main`、Railway 生产 `https://polyglobe.up.railway.app/` |
| 审计范围 | Three.js/WebGL、MapLibre 地理渲染、NASA 遥感数据、天文光照、性能、X/AI 数据管线、前端架构与安全、生产准备 |
| 审计方式 | 源码与配置只读检查、Git/远端核对、生产端点只读探测、本地开发服务运行、Windows 有头 Chrome 实测、自动化单测/脚本取证、模拟移动端 |
| 证据目录 | `docs/qa/production-audit/`（索引见文末） |
| 阶段约束 | 本轮仅阶段 A 只读审计。未修改业务代码，未提交、未推送、未部署，未修改 Railway 配置、生产数据库或 API Key。阶段 B 修复需逐项授权后进行。 |

> **口径说明（重要）**
> 1. 本报告严格区分三类信息：**本轮独立复核**、**既有验收记录**、**未能验证的项目**。既有验收记录（单测 26/26、E2E 34/34、TS 检查、生产构建、dist 冒烟、headless 229 FPS / 157.3 MB、无瓦片错误）本轮仅复跑了地图单测 26 项与天文单测 16 项；完整 E2E、TS 检查、完整生产构建本轮未重跑，均按“既有记录”标注。
> 2. **只有 Windows 桌面 Chrome 是真实设备实测**；移动端数据来自桌面 Chrome 390×844 DPR2 触屏模拟，不能等同于真机。macOS Safari、iPhone Safari、Android Chrome 真机均未验证。
> 3. **生产版本在审计期间发生了外部变化**：23:11 左右探测生产 `/api/health` 为 `892b7b0`；23:39 复查时已自动更新为 `b9aa00a`。审计未执行任何部署；所有结论截至 2026-12-23 23:40 CST。生产仍无地图引擎与 AI 精选接口。
> 4. 所有数据源授权结论均为工程合规评估，不构成正式法律意见；商业上线前需留存合同/条款快照并完成法务确认。

---

## 1. 执行摘要

### 1.1 总体结论

**POLYGLOBE 当前未达到生产上线标准（NO-GO）。**

当前仓库没有一个“单一可信发布候选”：本地 `main` 的已验收核心能力（双引擎地图、AI 精选）与 `origin/main`/生产的能力（X 实时动态）处在分叉的两条线上，且地图引擎仍是未跟踪文件。与此同时，生产环境缺少本轮验收通过的地图与 AI 能力，数据源商业授权与 SLA 未闭环，存在无鉴权的写/耗资源接口与 Three.js WebGL 上下文丢失白屏等问题，真实设备与长时间稳定性验证也不完整。

### 1.2 关键事实速览

- **Git/版本**：本地 `main` 为 `32ff0a3`（AI 提交线，相对 `origin/main` **ahead 3 / behind 5**），工作区混有 10 个已跟踪修改文件、默认 `git status` 下 87 个未跟踪路径（`-uall` 展开为 494 个文件条目）；`client/src/map-engine/` 9 个文件全部**未跟踪**。`origin/main` 为 `b9aa00a`，相对本地反而缺少全部地图和 AI 文件，但包含 11 个 X 文件。另一 worktree `D:\polyglobe-x-release` 的 `release/x-live` 停在 `3fcf728`，落后 `origin/main` 3 个提交。
- **生产版本**：审计开始时生产为 `892b7b0`，审计期间 23:39 自动升级到 `b9aa00a`（仅服务端 X 文件变更，客户端 bundle 仍为 `/assets/index-C4PIr2xU.js`，444,141 字符）。生产 bundle 扫描 `maplibre`、`MapEngine`、`AI 精选`、`AiHotBoard`、`/api/ai/` 均为 0；`/api/geo/meta`、`/api/ai/selection`、`/api/ai/hot` 均返回 HTTP 200 但 `content-type: text/html`（2,136 字节 SPA fallback），实质是**接口不存在**。本地现有 `client/dist` 为 `/assets/index-BBuXEy6_.js`（1,542,005 字符），包含地图与 AI。
- **本地地图验收与复核**：地图单测 **26/26 通过**（1,405 个 expect）、天文单测 **16/16 通过**（36 个 expect）。Windows 桌面 Chrome 有头实测（RTX 4060 Laptop、240Hz）：全球 240 FPS，日本 3D 地形 240 FPS，新加坡滨海湾 3D 建筑 240 FPS，连续缩放拖动 223.4 FPS，长帧 >33ms 为 0；埃及/日本/往返 3 次切换与快速进出均无黑屏/白屏，`mapCreateCount` 稳定为 2（React StrictMode 开发态首次双挂载，不随切换增长）。
- **主要缺陷**：东京都道府县定位因把整个小笠原/南鸟岛 MultiPolygon 纳入包围盒，zoom 仍为 5.1 且主城偏顶；US 州级标签出现 NE 中文与 OpenMapTiles 英文双源并存；Three.js WebGL 上下文丢失后地球区域整块变白、无兜底提示；移动端 attribution 固定 `42vh`，面板收起后错位；离线瓦片错误计数不重置、卫星源失败后永久降级至刷新。
- **数据源与授权**：Esri World Imagery 为直接调用 ArcGIS REST 瓦片，生产/商业使用需正式 Esri 授权或替换；OpenFreeMap 公共实例无 SLA，生产需评估自建缓存或商业服务；AWS Terrarium、Natural Earth、OSM/OpenMapTiles 的署名与合规待逐项固化；中国国界/审图合规未完成；建筑 `render_height` 为 OpenMapTiles 派生估计值，未独立核验精度。
- **安全与预算**：生产 `/api/refresh-news`、`/api/mark-channel-read`、`/api/translate-titles`、`/api/translate-article`、`/api/exposure`、`/api/track-view` 均无鉴权、无速率限制；`markPublishedRead` 修改的是**全局共享** `vf_publications.unread`。生产响应缺少 CSP/HSTS/X-Frame-Options/X-Content-Type-Options/Referrer-Policy。`.env.example` 仅 4 个键，而代码引用 35 个环境变量。生产 X 实际为 `provider: twexapi`、30 分钟、`dailyCap: 9000`、`balanceFloor: 2000`、余额 17,865、当日已用 600；与旧验收文档所述 XDataAPI/SocialData 双供应商、15 分钟、100/日、保护线 100 不一致，且 `origin/main` 中未发现 SocialData 实现。AI 预算护栏仅存在于本地 AI 代码，生产无 AI 接口，未在生产生效或验证。

### 1.3 五个必答问题

| 问题 | 结论 |
|---|---|
| 1. 当前是否达到生产上线标准？ | **否（NO-GO）**。没有一个同时包含地图、AI、X 且通过全量回归的可发布提交；P0/P1 问题未闭环。 |
| 2. 最大的三个风险？ | ① **版本分叉与生产自动部署风险**：本地缺 X、远端/生产缺地图和 AI，地图引擎未跟踪，且审计期间生产自动从 `892b7b0` 变为 `b9aa00a`；② **地图数据源授权与生产可用性风险**：Esri 直接瓦片商用授权、OpenFreeMap/AWS 无 SLA 与备源、中国审图合规未闭环；③ **安全与稳定性风险**：无鉴权写/耗资源接口与全局阅读态、Three.js WebGL 丢失白屏、真机与长稳未验证、X 供应商/预算政策漂移。 |
| 3. 上线前必须解决？ | `AUD-01`（P0，冻结并整合单一发布基线/停止自动部署）、`AUD-02`（授权与 SLA/备源/审图）、`AUD-03`（鉴权/限流/共享状态）、`AUD-04`（WebGL 丢失兜底）、`AUD-05`（真机矩阵与长稳）、`AUD-14`（X 供应商与预算口径确认）；并补齐安全响应头、环境变量文档、生产 DB 备份与回滚演练。 |
| 4. 可上线后继续优化？ | `AUD-06`（东京等行政区 fit 算法）、`AUD-07`（双 admin1 标签层）、`AUD-08`（移动端 attribution 错位）、`AUD-09`（离线/瓦片重试细节）、`AUD-10`（光照真实性增强）、`AUD-11`（CountUp StrictMode）、`AUD-12`（文档/配置整理）、`AUD-13`（监控与 CI 完善）、`AUD-15`（旧 X Intelligence 自动联动与最新约束冲突）。其中 `AUD-06`/`AUD-07`/`AUD-08` 建议在预生产阶段一并修掉。 |
| 5. 是否建议进入 Railway 预生产部署？ | **有条件建议进入独立预生产（Preprod），不建议直接升级当前生产**。前置条件：固定 `release/*` 提交并关闭“main 推送即自动上生产”、完成 AUD-01/03/04 修复并通过全量 E2E/构建、给出数据源授权或替换结论、配置独立预生产实例/数据库/卷与备份回滚演练。 |

---

## 2. 当前架构图

### 2.1 代码能力分布（两条分叉线）

```text
本地 main（32ff0a3 + 未提交工作区）                origin/main（b9aa00a） / Railway 生产
┌─────────────────────────────────────┐          ┌─────────────────────────────────────┐
│ React + Vite 前端                    │          │ React + Vite 前端                    │
│  ├─ App / FeedTabs / 新闻面板        │          │  ├─ App / FeedTabs / 新闻面板        │
│  ├─ Three.js Globe.tsx（GLOBAL）     │          │  ├─ Three.js Globe.tsx（GLOBAL）     │
│  ├─ MapLibre MapEngine.tsx（未跟踪） │          │  ├─ XFeedPanel.tsx（懒加载，独立面板）│
│  ├─ AI 精选组件（B2/B3）             │          │  └─ 无 map-engine / 无 ai / 无 AI API │
│  └─ 无 server/src/x、无 X 面板        │          │                                     │
├─────────────────────────────────────┤          ├─────────────────────────────────────┤
│ Bun 单进程服务 server/src/index.ts    │          │ Bun 单进程服务 server/src/index.ts    │
│  ├─ SQLite data/app.db（WAL）        │          │  ├─ SQLite data/app.db（WAL）        │
│  ├─ 新闻抓取/翻译/发布与验证          │          │  ├─ 新闻抓取/翻译/发布与验证          │
│  ├─ AI 网关/预算/缓存：ai_* 表        │          │  ├─ 无 AI 模块                        │
│  └─ 无 X API/库                       │          │  └─ X 模块：独立 data/x.db            │
│                                     │          │       table: x_meta/x_accounts/       │
│                                     │          │       x_posts/x_ledger/x_holds/x_runs │
│                                     │          │       provider: TwexAPI（xdata 备用） │
│                                     │          │       SocialData 未在代码中发现        │
└─────────────────────────────────────┘          └─────────────────────────────────────┘
```

### 2.2 目标双引擎运行时（本地地图/AI 版本）

```text
用户输入（滚轮/拖拽/点击国家/新闻/面板）
                │
        ┌───────▼────────┐
        │ 地图状态机       │  GLOBAL ⇄ TRANSITION_TO_MAP ⇄ MAP_ACTIVE ⇄ TRANSITION_TO_GLOBE
        │ map-engine/state │  mapCreateCount 固定；过渡中锁定交互、避免重复实例
        └───┬────────┬───┘
            │        │
   ┌────────▼───┐  ┌─▼──────────────────────────────────────────────┐
   │ Three.js   │  │ MapLibre GL JS MapEngine                       │
   │ Globe.tsx  │  │  ├─ style.ts：OpenFreeMap 矢量 / Esri 卫星 /   │
   │ 地球/大气/  │  │  │   NE2 relief / AWS Terrarium DEM /         │
   │ 云层/太阳/  │  │  │   admin0/admin1 GeoJSON / 3D 建筑 / 标签    │
   │ 月亮/夜灯/  │  │  ├─ geo.ts：国家识别、MultiPolygon 包围盒、fit │
   │ 国家轮廓/   │  │  ├─ lighting.ts：subsolarPoint、天空、光照、   │
   │ 新闻热点    │  │  │   hillshade                                  │
   └────────────┘  │  └─ news.ts：国家/地区新闻联动                 │
                   └──────────────────────────────────────────────┘
```

### 2.3 新闻、AI、X 的隔离关系（代码/运行核验）

| 子系统 | 存储/接口 | 本轮核验结论 |
|---|---|---|
| 新闻正文/发布 | `app.db` 的 `publications`/`vf_publications` 等；`server/src/publications.ts` | 生产正常运行；阅读态为全局共享（见 AUD-03） |
| AI 精选（本地） | 仅写 `ai_analyses`、`ai_briefings`、`ai_calls`；`server/src/ai/*`；接口 `/api/ai/selection`、`/api/ai/hot`、`/api/ai/briefing/:iso` | 本地 `/api/ai/hot` 返回真实聚簇数据；`selection` 因 dummy key 返回 `available:false, reason:"pending"`；`briefing/JPN` 返回 `no_data`（newsCount 10, analyzedCount 0）；未发现覆盖原始新闻的写入路径。生产无 AI 接口。 |
| X 实时动态（生产/origin） | 独立 `data/x.db`，表 `x_meta/x_accounts/x_posts/x_ledger/x_holds/x_runs`；`/api/x/feed`、`/api/x/status`；`XFeedPanel.tsx` 无 props 懒加载 | 生产 X 状态 `status:"ok"`、`provider:"twexapi"`、`lastSuccessAt 2026-12-23T14:57:38Z`（23:39 复查为 15:27:59Z）、`emptyCallsLast24h:0`、`heldTotal:0`；前端文案明确“独立数据源 · 原帖未核验，不进入新闻正文库与 AI 精选”；点击“X 动态”地球保持 GLOBAL 未移动；代码无 `ai_`/`publications` 引用（仅独立 x.db）。 |

---

## 3. Git 与生产版本状态

### 3.1 Git 状态（只读检查）

| 项 | 值 |
|---|---|
| 本地仓库 | `D:\polyglobe`，分支 `main`，HEAD `32ff0a3`（`feat(ai): add AI selection pipeline and insight cards`） |
| 另一 worktree | `D:\polyglobe-x-release`，分支 `release/x-live`，HEAD `3fcf728`（`fix(x): pace xdataapi requests to respect 1 rps limit`） |
| 本地 `HEAD` 与 `origin/main` | `3 ahead / 5 behind`（`origin/main` = `b9aa00a`，2026-12-23 23:39 fetch） |
| `release/x-live` 与 `origin/main` | `0 ahead / 3 behind` |
| `origin/main` 关键树 | `client/src/map-engine/`：**0 文件**；`server/src/ai/` + `client/src/ai/`：**0 文件**；`server/src/x/` + `client/src/x/`：**11 文件** |
| 本地 HEAD 能力 | 已包含 AI 提交线（`c636c94` → `d77c762` → `32ff0a3`）；**无任何 X 文件** |
| 本地工作区 | 10 个已跟踪文件修改（`bun.lock`、`package.json`、`client/src/App.tsx`、`Globe.tsx`、`api.ts`、`FeedTabs.tsx`、`arrival.css`、`theme.css`、`ai/ai.css`、`server/src/index.ts`，+998/−75）；默认 `git status --short` 显示 87 个未跟踪路径；`-uall` 展开 494 个文件条目（`server/geo` 252、`docs/qa` 159、`scripts/qa` 41、`client/src` 22、`server/src` 8 等，包含本轮审计新增证据）。`client/src/map-engine/` 9 个文件全部未跟踪。 |
| 提交纪律 | 本轮未执行 `git add`/`commit`/`push`/`reset`/`clean`/`checkout`；仅执行过 `git fetch origin main` 更新远端跟踪引用。 |

### 3.2 生产版本变化时间线（审计只读观测）

| 时间（CST） | 观测 | 证据 |
|---|---|---|
| 23:11 左右 | 生产 `/api/health` 返回 `build:"892b7b0"`；HTML 引用 `/assets/index-C4PIr2xU.js`（444,141 字符）、`/assets/index-B4bi4sQL.css`、`/assets/Globe-CftzQeC9.js`；bundle 扫描 maplibre/MapEngine/AI 精选/AiHotBoard//api/ai/ 均 0，`X 动态` 3、`热点发现` 1 | `prod/health-latest.json` 早期抓取、`prod/index.html`、`prod/prod-bundle-scan.txt` |
| 23:14–23:30 | 生产浏览器只读实测：`hasMap:false`、`hasAi:false`、`hasX:true`；X 面板 95 条 X 链接、独立声明与 TwexAPI 预算/轮询信息；地球保持 GLOBAL 未移动 | `prod/prod-browser.json`、`prod/x-feed-sample.json`、`visual/prod-desktop.png`、`visual/prod-x-panel.png` |
| 23:14 左右 | `origin/main` 由 `892b7b0` 推进至 `b9aa00a`（`Add official AI and technology accounts to Twex polling rotation`，仅改 5 个 `server/src/x/*` 文件） | `git/git-state.txt`（原始）、`git/git-state-refreshed.txt` |
| 23:39 | 生产 `/api/health` 返回 `build:"b9aa00a"`（time `2026-12-23T15:39:17Z`）；HTML 仍引用同一客户端 bundle `/assets/index-C4PIr2xU.js`；`/api/geo/meta`、`/api/ai/selection`、`/api/ai/hot` 仍为 `200 text/html` 2,136 字节 SPA fallback；`/api/x/status` 返回 `twexapi`、`dailySpent:600`、`balance:17865` | `prod/health-latest.json`、`prod/index-latest.html`、`prod/index-latest.js`、`prod/prod-bundle-scan-latest.txt`、`prod/x-status-latest.json` |

**结论**：生产由 GitHub `main` 自动部署（审计期间外部推送触发了构建发布），且客户端 bundle 未变，说明 `b9aa00a` 仅服务端 X 逻辑变化。生产仍只有旧版 Three.js 地球 + 新闻 + TwexAPI X 面板，不包含本轮验收通过的地图引擎与 AI 精选。审计无法控制外部推送，后续所有版本结论均须绑定 commit 与资产哈希。

### 3.3 本地构建产物与旧文档状态

- 本地 `client/dist` 现有产物为 `/assets/index-BBuXEy6_.js`（1,542,005 字符），扫描到 MapEngine 3、map-engine 1、AI 精选 12、`/api/ai/` 3、热点发现 5、X 0；maplibre 位于独立 MapEngine chunk；CSS `/assets/index-AGn60IZz.css`。**该 dist 为既有构建产物，本轮未重新执行完整生产构建**，其与当前工作区的精确一致性未重新验证。
- `docs/POLYGLOBE-X-实时动态-生产上线验收报告.md` 已过期：其中记载的生产版本 `3fcf728`、XDataAPI、15 分钟、100 次/日、余额保护线 100、余额 721.5→661.5，与当前生产（`b9aa00a`、TwexAPI、30 分钟、9000/日、floor 2000、余额 17,865）全部不一致，不得再作为验收依据。

---

## 4. 地图视觉基准（P0 冻结）

### 4.1 基准范围

以本地 `main`（`32ff0a3` + 当前未提交地图/AI 工作区）已通过验收的地图视觉为基准，基准资产包括：

- 既有验收：`docs/qa/map-engine/01-global-threejs.png` 至 `19-maplibre-globe-atmosphere.png`（19 张截图）、`polyglobe-dual-engine-demo.webm`、`metrics.json` 及日志。
- 本轮新增：`docs/qa/production-audit/visual/local-desktop-global.png`、`local-desktop-egypt.png`、`local-desktop-back-global.png`、`local-desktop-japan.png`、`local-desktop-japan-prefecture.png`、`local-desktop-japan-vector.png`、`local-desktop-after-zoom-pan.png`、`local-desktop-dem-terrain-live.png`、`local-desktop-singapore-3d.png`、`local-desktop-offline.png`、`local-desktop-after-online.png`、`local-mobile-global.png`、`local-mobile-japan.png`、`local-mobile-japan-panel-collapsed.png`、`recheck-terrain.png` 等。
- 生产基准（旧版）：`visual/prod-desktop.png`、`prod-x-panel.png`、`prod-mobile.png`。

### 4.2 视觉基准覆盖矩阵

| 基准场景 | 验收/审计截图 | 本轮观察到的情况 |
|---|---|---|
| Three.js 全球地球（深空、真实贴图、大气、云层、太阳/月亮、夜灯、国家轮廓、新闻热点） | `01-global-threejs.png`、`local-desktop-global.png` | 保持完整；深空与地球沉浸感正常；未出现多余矩形贴片；Earth 未被删除 |
| 全球 → 埃及连续过渡与 MAP_ACTIVE | `02-egypt-map-active.png`、`local-desktop-egypt.png` | 过渡 2,560ms；zoom 4.8；tileCount 89；tileErrors 0；admin1 27；无黑/白屏与突然跳转 |
| 返回全球与往返 | `03-back-to-global.png`、`14-japan-after-roundtrip.png`、`local-desktop-back-global.png` | 返回 848ms；3 次往返稳定，无残影、无双地球、`mapCreateCount` 不变 |
| 日本国家级、都道府县、矢量底图、DEM 地形 | `04-japan-map-active.png`、`04b-japan-prefectures.png`、`05-japan-vector-basemap.png`、`06-japan-vector-terrain.png`、`local-desktop-japan*.png`、`local-desktop-dem-terrain-live.png`、`recheck-terrain.png` | 国家视野/矢量/夜间 3D 地形正常；**已知缺陷**：东京都道府县 fit 偏心（AUD-06） |
| 中国省级行政区 | `07-china-province-guangdong.png` | 广东选中与省界/中文标签正常（zoom 5.2 仅 admin1 8 个中文标签） |
| 美国州级行政区 | `08-usa-states.png`、`08b-usa-california-state.png` | 州界正常；**已知缺陷**：zoom 5 出现 NE 中文与 OMT 英文州名混用（AUD-07） |
| 印度尼西亚多岛 | `09-indonesia-archipelago.png` | 多岛范围适配正常 |
| 俄罗斯大范围边界 | `10-russia-wide.png` | 大范围边界 fit 正常 |
| 跨国际日期变更线（斐济） | `11-fiji-antimeridian.png` | 反经线处理正常，无整屏回绕 |
| 新加坡小国自适应与街道级 | `12-singapore-small-country.png`、`13-singapore-street-level.png` | 小国 zoom 适配正常 |
| 新加坡滨海湾 3D 建筑 | `13b-singapore-3d-buildings.png`、`local-desktop-singapore-3d.png` | 渲染 1,389 栋；`render_height` 覆盖率 100%；195 种高度；高度范围 −3~305m；extrusion opacity 0.88 |
| 卫星源失败回退 | `15-satellite-failure-fallback.png` | 回退到低分辨率地形晕渲替代，不显示空白；但失败后永久降级直到刷新（AUD-09） |
| 离线告警/恢复 | `16-network-offline-alert.png`、`local-desktop-offline.png`、`local-desktop-after-online.png` | 告警可显示、地图与新闻仍可见；错误计数不重置、重试为整页 reload（AUD-09） |
| 移动端 | `17-mobile-japan.png`、`local-mobile-*.png` | 无横向溢出，触屏拖动有效；attribution 收起面板后错位（AUD-08） |
| MapLibre Globe 球体 + 深空大气 | `19-maplibre-globe-atmosphere.png` | 球缘/大气正常，背景与地球风格一致 |
| 深浅主题 | `local-theme-toggled.png` | 切换后布局与地图正常显示 |

### 4.3 关键参数清单与冻结项

| 模块 | 关键参数 / 取值 | 代码位置 |
|---|---|---|
| Three.js 地球纹理 | NASA Blue Marble: Next Generation（2004-07）2k/4k/8k 贴图、`relief-2k.jpg`、2002 云图、VIIRS 2016 夜灯、SDO HMI 太阳、LRO 月球；尺寸/哈希/授权见 `docs/PHASE2-EARTH.md` | `client/src/Globe.tsx`、`docs/PHASE2-EARTH.md` |
| 地图数据源 ID | `vector`、`satellite`、`relief`、`terrain`、`admin1`、`admin1Labels`、`countries`、`markers` | `client/src/map-engine/style.ts:22-31` |
| OpenFreeMap 矢量 | `https://tiles.openfreemap.org/planet`（style JSON 驱动，maxzoom 由远端 style 决定） | `style.ts:103-110` |
| Esri World Imagery | `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`，`tileSize:256`，`maxzoom:19` | `style.ts:111-119` |
| NE2 晕渲回退 | `https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png`，`tileSize:256`，`maxzoom:6` | `style.ts:120-126` |
| AWS Terrarium DEM | `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`，`tileSize:256`，`maxzoom:15`，`encoding:"terrarium"` | `style.ts:127-136` |
| 海岸线与边界高亮 | 海岸线环境光；国家/行政区边界线与高亮层 | `style.ts:269-367` |
| 3D 建筑 | `minzoom 12.6`；仅高度 `max(3, coalesce(render_height, height, 6))`；底高 `render_min_height`；extrusion opacity 卫星 `0.72` / 矢量 `0.88` | `style.ts:579-616` |
| 大气与天空 | 卫星天空 `#01030a`/`#0a2744`；矢量天空 `#020814`/`#0d3352`；`atmosphere-blend` 随 zoom：0→1、5→0.96、8→0.78、11→0.34、13→0 | `client/src/map-engine/lighting.ts:108-119` |
| 地形与相机 | `terrain exaggeration 1.35`；`zoom ≥ 3` 自动 pitch 45°；“3D 视角”按钮 `zoom ≥ 11.6` 时 pitch 50°、bearing −18° | `MapEngine.tsx` 地形/相机控制 |
| 太阳方向 | `subsolarPoint` / `solarLightAt` 统一太阳方向；MapLibre `light.position = [1.25, azimuth, polar]` | `client/src/map-engine/lighting.ts:55-101,140-157` |
| 标签层 | NE `admin1-label`、OpenMapTiles `place-state` 等标签层 + 优先级/碰撞管理 | `style.ts:670-745` |
| 状态机 | `GLOBAL` / `TRANSITION_TO_MAP` / `MAP_ACTIVE` / `TRANSITION_TO_GLOBE` | `client/src/map-engine/state.ts`、`MapEngine.tsx` |

**不允许随意修改的冻结参数（需先做截图对比并重新验收）**：NASA 地球纹理与夜灯/云层配置；深空天空色与大气混合曲线；统一太阳方向计算；DEM 夸张系数 1.35；自动 pitch 45° 与 3D 视角参数；建筑高度表达式与透明度；海岸线环境光；国家/行政边界高亮配色；四态状态机与过渡时序；五级 LOD 切换阈值；新闻/热点视觉优先级；X 面板不遮挡、不自动移动地球镜头。

### 4.4 已发现视觉缺陷（详见第 10 节）

- `AUD-06` 东京都道府县定位偏心、缩放过度。
- `AUD-07` 省级/州级标签双源并存，中英文与覆盖不一致。
- `AUD-08` 移动端 attribution 收起面板后固定 `42vh` 错位/遮挡。
- `AUD-09` 离线与卫星失败后的状态残留（非纯视觉，影响画面）。
- `AUD-04` Three.js WebGL 上下文丢失后整块白屏无提示（影响视觉与可用性）。
- `AUD-11` 本地开发 StrictMode 顶栏“0 个频道”（生产无此问题）。

---

## 5. 真实设备性能

### 5.1 测试环境与口径

| 项 | 内容 |
|---|---|
| 真实设备 | Windows 桌面 Chrome 159（有头模式），NVIDIA GeForce RTX 4060 Laptop GPU，24 线程，`deviceMemory 16GB`，屏幕 1440×900，系统/面板帧节奏实测 240Hz |
| 测量方式 | Playwright 驱动真实 Chrome 有头窗口，`bringToFront` + `document.visibilityState === "visible"` 校验；CDP 指标与 `performance.memory`；详见 `scripts/qa/audit-production.mjs`、`audit-recheck.mjs` |
| 有效数据 | `perf/recheck.json`、`perf/recheck.log`、`perf/long-run-recheck.json`（`bringToFront` 复核） |
| 无效数据剔除 | `perf/desktop-real-chrome.json` 首次脚本后半段因窗口被遮挡/系统节流出现 1 FPS（terrain 0.7 FPS、Singapore 1 FPS），已弃用该段，不得作为性能结论 |
| 既有独立口径 | 既有 headless 验收 229 FPS / 内存 157.3 MB，与本次 240Hz 有头实测口径不同，不混用 |
| GPU 显存 | 浏览器不暴露显存精确值；本轮**未测量**，仅记录瓦片数量与进程内存，不把估算当实测 |

### 5.2 实测结果（Windows 桌面 Chrome 有头）

| 场景 | 测量结果 | 备注 |
|---|---|---|
| 首次加载到 `arrived` | 6,886ms；`earth-textures-ready` 3,101ms、`earth-start` 3,333ms、`earth-arrived` 6,875ms | 本地开发服务 + 网络加载 NASA 纹理；冷启动 |
| 全球 6s 采样 | 961 帧，**240 FPS**；p50 4.2ms、p95 4.3ms、p99 4.4ms；>33ms 长帧 0；DOM 653、canvas 4；`performance.memory` 约 41MB | 稳定满帧 |
| 日本中部 3D 地形（zoom 8.2、pitch 45°、terrain=true、当地夜间太阳高度 −75.2°） | **240 FPS** | 复核有效数据；夜视图见 `visual/recheck-terrain.png` |
| 新加坡滨海湾 3D 建筑（zoom 街道级、pitch 倾斜） | **240 FPS**；渲染 1,389 栋；`render_height` 100% 覆盖、195 种高度、范围 −3~305m、extrusion opacity 0.88 | 见 `visual/local-desktop-singapore-3d.png` |
| 连续滚轮缩放 + 拖动 | **223.4 FPS**；p50 4.2ms、p95 8.3ms、p99 8.4ms、max 29.1ms；>33ms 长帧 0 | 见 `visual/local-desktop-after-zoom-pan.png` |
| 全球长时运行（0/12/24s） | `performance.memory` 41.1→40.9→43.6MB；CDP JSHeap 16.6→16.4→19.1MB；DOM 653→751；Nodes 1,325→1,542→1,506 | 仅 24s，无持续增长；不能替代 >1h 稳定性 |
| 切入日本地图后长时运行（初始化→12s→24s） | MapLibre 初始化瞬时 CDP 128.7MB；12s 回落 48.0MB、24s 49.1MB；`performance.memory` 168.6→82.1→83.3MB | 初始化峰值 + GC 回落正常；同样仅 24s |
| 生产地图性能 | **未测** | 生产无地图引擎 |

### 5.3 双引擎过渡与状态机实测

| 测试 | 结果 |
|---|---|
| 全球 → 埃及 | 总过渡 **2,560ms**（MapLibre loadMs 1,678、fitMs 1,538）；zoom 4.8；tileCount 89；tileErrors 0；admin1Count 27；无黑/白屏 |
| 埃及 → 全球 | **848ms**，稳定回到 GLOBAL |
| 全球 → 日本 | 2,420ms；admin1 47 |
| 往返 3 次 | 进入 EGY/JPN：111ms / 3,406ms / 3,399ms；退出：2,388 / 2,407 / 2,411ms；`mapCreateCount` 始终为 2（React StrictMode 开发态首次双挂载，3 次循环及快速进出后不增长）；`errors` 均为空 |
| 快速“进入 USA 后 80ms 退出” | 最终稳定 GLOBAL，无状态残留 |
| 生产环境状态机 | 未验证（生产无地图引擎） |

### 5.4 移动端（模拟，非真机）

Chrome 390×844、DPR 2、触屏模拟：无横向溢出；地图容器 373×718；新闻面板 359×354，点击“收起”后高度 51px；CDP touch drag 使地图中心从 `[138.46, 24.90]` 移到 `[131.87, 26.79]`；可返回全球；控制台有 `aria-hidden` 焦点警告（返回按钮焦点位于 aria-hidden 容器内）；移动端“头条”抽屉未验证成功；收起面板后 attribution 固定在 `calc(42vh + 12px)` 附近甚至展开多行遮挡地图中部（`visual/local-mobile-japan-panel-collapsed.png`）。**不代表真实 iPhone/Android 表现。**

### 5.5 内存/上下文/网络异常摘要

- WebGL 上下文丢失测试（通过 `WEBGL_lose_context`）：Three.js 828×806 canvas 丢失后地球区域整块变白、无错误提示/无 fallback（`visual/context-during.png`、`context-lost-globe.png`）；调用 `restoreContext()` 后拖动可恢复（`context-after.png`）。MapLibre canvas 丢失后短暂黑屏（`context-map-during.png`），随后自动恢复 `MAP_ACTIVE`、tileErrors 仍为 0（`context-map-after.png`）。
- 离线测试：断网告警文案“网络已断开地图瓦片暂时无法加载；当前画面与新闻列表仍可查看。重试”；重试按钮实际整页 reload；断网后记录 9 条 error（terrain-dem/openmaptiles）；恢复网络后告警消失、`online=true`，但 `tileErrors`/`errors` 不清零；卫星底图累计失败 3 次后永久 `satelliteFailed=true` 直到刷新（无自动重试/指数退避）。
- 网络请求总数：本轮未系统统计全页请求数；已记录过渡期间瓦片数 89、tileErrors 0 及多种失败计数，完整请求瀑布图列为后续补测项。

---

## 6. 地图数据源与授权审计

### 6.1 实测与来源清单

> 实测方式：对实际瓦片/样式 URL 发 HEAD/GET 只读检查，证据 `docs/qa/production-audit/api/tile-headers.json`；时间 2026-12-23。

| 数据类别 | 实际来源与代码位置 | 实测响应 | 最大缩放 / 更新频率 | 授权与商业使用条件 | 生产适用性结论 |
|---|---|---|---|---|---|
| 卫星影像 | Esri World Imagery 直接瓦片 `server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`（`style.ts:111-119`），署名 `ESRI_ATTRIBUTION` | 200 `image/jpeg`，`cache-control: max-age=86400`，`ACAO: *` | `maxzoom: 19`；影像更新随区域不同、无逐瓦片版本锁定/更新 SLA | 直接调用 ArcGIS REST 服务需遵循 Esri 条款并取得相应许可；可访问不等于可商业/生产使用。署名必须保留（Esri, Maxar, Earthstar Geographics, GIS User Community） | **需要授权或替换**：可本地开发/演示；生产/商业上线前必须确认 Esri 授权合同，或替换为有明确生产授权的影像服务（含备用源） |
| 矢量瓦片（道路/建筑/地名/POI） | OpenFreeMap `https://tiles.openfreemap.org/planet`（`style.ts:106-110`） | 200 `application/vnd.mapbox-vector-tile`，`cache-control: public, max-age=315360000`，`ACAO: *`；style JSON 200 `application/json`，`max-age=86400` | 矢量源 maxzoom 由远端 style 决定（通常 14，需锁定 style 版本核实）；数据来自 OSM，OpenFreeMap 更新频率未取得 SLA 承诺 | OpenFreeMap 免费公共实例；底层 OSM 数据 ODbL、OpenMapTiles schema；必须保留 OSM/OpenMapTiles/OpenFreeMap 署名。公共实例无 SLA、可能限流或变更 | **可本地使用；可商业使用但生产需加固**：建议自建缓存/商业 SLA 或保留商业备源；不能当作有生产 SLA 的服务 |
| 地形高程 DEM | AWS Terrain Tiles / Mapzen Terrarium `s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`（`style.ts:127-136`） | 200 `image/png`，44,536 字节；HEAD 未见 `cache-control`/`ACAO` | `maxzoom: 15`、`encoding: terrarium`；静态开放数据集，更新频率未保证 | AWS Open Data / Mapzen Terrarium 衍生，需遵守 AWS Registry 与数据源署名要求；本轮未完成生产条款逐条法务确认 | **可本地使用；生产需复核条款并自建缓存/备源**；HEAD 无 CORS/缓存头需在真实生产域名验证 |
| 地形晕渲回退 | OpenFreeMap Natural Earth II `tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png`（`style.ts:120-126`） | 200 `image/png`，`cache-control: max-age=315360000`，`ACAO: *` | `maxzoom: 6`；静态 | Natural Earth 为 Public Domain；署名 `Relief fallback: Natural Earth II · OpenFreeMap` | **可生产使用**（仅低分辨率回退，不等于高清卫星） |
| 国家边界 Admin 0 | Natural Earth Admin 0 1:10m `client/src/assets/geo/ne_10m_admin_0_countries.geojson` | 本地 GeoJSON；版本需随仓库锁定 | 1:10m 静态数据；Natural Earth 版本更新 | Natural Earth Public Domain；仍需处理争议边界/中国国界表述与地图审图合规 | **可本地使用；生产前必须完成中国审图/争议边界合规确认** |
| 省级行政区 Admin 1 | Natural Earth Admin 1 + 补充数据 `server/geo/admin1/` 251 个 JSON（`server/geo/countries.json`） | 本地数据，251 个 admin1 文件 | 静态数据；补充数据版本/精度逐国不同 | Natural Earth Admin 1 Public Domain；**仓库未见统一逐文件 LICENSE/SOURCE 清单**，补充来源授权无法逐国核验 | **需要补齐来源与授权清单**；未补齐前不满足“全部数据源明确授权”的生产要求 |
| 城市/城区/道路/建筑 | 来自 OpenFreeMap/OpenMapTiles 矢量瓦片（OSM 衍生） | 同上矢量瓦片 | 道路按等级样式；建筑 `minzoom 12.6`；OSM 更新频率随区域 | OSM ODbL + OpenMapTiles/OpenFreeMap 署名；建筑高度 `render_height`/`height` 来自 OpenMapTiles 数据，`render_min_height` 做底高；高度为派生估计值 | **可本地使用**；生产需保留 ODbL 署名与开源义务；建筑高度为估计值不作为测量数据宣传 |
| 渲染库与字体 | MapLibre GL JS（BSD-3）、Three.js（MIT）、React 等；地图字形/符号来自 OpenFreeMap style | 代码依赖 | — | BSD-3/MIT 允许商用，保留许可证；字形/符号随 OpenFreeMap/OSM 署名 | **可生产使用**（保留许可证与署名） |

### 6.2 建筑高度抽样（OpenMapTiles `render_height`）

| 区域 | 抽样要素 | 有值率 | 高度种类 | 高度范围 | ≤0 值数量（样式钳制到 3m） |
|---|---|---|---|---|---|
| 新加坡 | 1,290 / 1,290 | 100% | 195 种 | −3 ~ 305m | 4 |
| 巴黎 | 457 / 457 | 100% | 62 种 | 0 ~ 96m | 5 |
| 纽约 | 5,472 / 5,472 | 100% | 304 种 | 0 ~ 472m | 1 |
| 开罗 | 134 / 134 | 100% | 57 种 | 0 ~ 187m | 2 |

结论：采样区域 `render_height` 覆盖率 100%，但不代表全球覆盖；高度为 OpenMapTiles 派生估计值，**未独立核验真实建筑测绘精度**；≤0 值被样式钳制为 3m 的逻辑是已知视觉处理，需在数据说明中披露。证据：`compat/building-labels.json`。

### 6.3 数据源授权红黄绿清单

| 数据源 | 可本地使用 | 可商业使用 | 需要授权/确认 | 不适合生产 | 需要替换/加固 |
|---|---|---|---|---|---|
| Esri World Imagery 直接瓦片 | 是（本地演示） | 未确认（需 Esri 许可） | **是** | 无正式授权时**不适合生产** | 取得授权或替换为有生产许可影像服务 |
| OpenFreeMap 公共实例 | 是 | 数据开源可商用；服务按公共条款 | 需确认条款快照/SLA | 无 SLA 的公共实例不适合作为唯一生产依赖 | 自建缓存/商业备源/限流 |
| AWS Terrarium | 是 | 待法务确认 | **是**（条款/署名） | 未确认前不建议作为唯一来源 | 复核条款、CORS/cache、备源 |
| Natural Earth（Admin 0/1、NE2） | 是 | 是（Public Domain） | 中国审图/争议边界需专项确认 | 未完成审图前中国区域上线需谨慎 | 补来源清单与审图结论 |
| OSM / OpenMapTiles / 建筑 `render_height` | 是 | 是（ODbL/署名） | 保留 ODbL 与 attribution | 否（建筑高度精度有限） | 保留署名、精度披露、必要时替换高度源 |
| 补充 Admin 1 数据（251 文件中的非 NE 部分） | 未知（缺逐文件清单） | 未知 | **是** | 未补齐授权前不适合生产 | 补逐文件 LICENSE/SOURCE 清单 |

---

## 7. 天文光照真实性

### 7.1 数值核验（通过）

`scripts/qa/audit-solar.ts` 与 `solar/solar-check.json`、单测日志 `compat/unit-solar.log`（**16/16 pass、36 expect**）：

| 检验项 | 结果 |
|---|---|
| 2026 夏至太阳直射点纬度 | +23.438°（理论约 +23.44°，正确） |
| 2026 冬至太阳直射点纬度 | −23.438°（正确） |
| 2026 春分 / 秋分 | 0.002° / 0.001° |
| 6 小时经度漂移 | −89.97°（≈ −90°，正确） |
| 2026-12-23T15:00Z 太阳高度 | 东京 −77°（当地夜间）、伦敦 +5.3°（当地低太阳） |
| 单测 | 16 pass / 0 fail / 36 expect |

结论：`subsolarPoint` 与 `solarLightAt` 的核心天文计算正确，Three.js 与 MapLibre 统一太阳方向的设计成立。

### 7.2 真实性与一致性缺口

| 项 | 现状 | 严重度 | 说明 |
|---|---|---|---|
| MapLibre 光照刷新时机 | 仅在 `style.load` 与 `moveend` 更新（`MapEngine.tsx:511-527,551-561`） | P3（AUD-10） | 连续拖动期间与长时间静置时不随真实时间更新，太阳方位滞后 |
| 夜间光照 | 冷蓝补光 `#9db7dc`、polar 最大 178°（`lighting.ts:72-88`）；`light.position=[1.25, azimuth, polar]` 夜间会从地平线下方打光 | P3（AUD-10） | 属于视觉模拟，**不是真实月光方向**；不得宣传为真实月照天文模拟 |
| 月光方向 | 未根据真实月球位置计算月光方向 | P3 | 如需真实月光，应接入月球星历；否则明确标注为视觉补光 |
| Hillshade | 仅同步方位角（`lighting.ts:153`），无太阳高度角输入 | P3（AUD-10） | 地形阴影方向跟随太阳方位，但不是严格 DEM 太阳高度角几何 |
| 大气边缘 | 天空/大气随 zoom 的 `atmosphere-blend` 渐变并在多个视图目视正常 | 通过（目视） | 未做大气光学定量测试 |
| 不同纬度/季节 | 数值检验覆盖二至二分与 12 月 23 日东京/伦敦；未逐时区逐季节截图对比 | 部分验证 | 算法正确，渲染一致性仅抽样目视 |

**建议**：保持“太阳方向真实计算”的现有优势；在连续动画与静置时用节流时钟更新光照（不影响帧率）；将夜间补光在文档/UI 标注为视觉模拟；若产品要声称“真实月球方向/严格太阳高度角阴影”，再引入月球星历与基于太阳高度角的 hillshade 计算；回归时增加连续拖动 30s 的光照方向一致性检查与四季昼夜截图。

---

## 8. 全系统回归结果

### 8.1 自动化与验收总表

| 测试项 | 来源/口径 | 结果 | 证据 |
|---|---|---|---|
| 地图单测（Vitest） | **本轮独立复跑** | **26 pass / 0 fail / 1,405 expect** | `compat/unit-map.log` |
| 天文光照单测 | **本轮独立复跑** | **16 pass / 0 fail / 36 expect** | `compat/unit-solar.log` |
| TypeScript 检查 | 既有验收记录（本轮未重跑） | 通过 | 既有记录；本轮未复验 |
| 完整 E2E 34 项 | 既有验收记录（本轮未重跑） | 34/34 | 既有记录；`docs/qa/map-engine/` |
| 生产构建 + dist 冒烟 | 既有验收记录（本轮未重跑） | 通过 | 既有记录；本地现有 dist bundle scan |
| headless 性能快照 | 既有验收记录（口径不同于本轮） | 229 FPS / 157.3 MB / 瓦片错误 0 | 既有记录；不当作真实设备 |
| Windows 桌面 Chrome 有头性能 | **本轮实测** | 240 FPS 等（见第 5 节） | `perf/recheck.json`、`perf/long-run-recheck.json` |
| 双引擎往返/转移 | **本轮实测（本地开发）** | 通过；详见第 5.3 节 | `perf/recheck.json`、`compat/compat-ui.json` |
| WebGL 上下文丢失 | **本轮实测（本地开发）** | Three.js 白屏无提示；MapLibre 自动恢复 | `compat/context-lost*.json`、`visual/context-*.png` |
| 离线/恢复 | **本轮实测（本地开发，CDP offline）** | 告警可显示；错误计数残留、重试整页 reload | `visual/local-desktop-offline.png`、`local-desktop-after-online.png`、`perf/recheck.json` |
| 建筑/标签抽样 | **本轮实测（本地开发）** | 建筑覆盖率 100%（抽样）；标签双源不一致 | `compat/building-labels.json`、`compat/building-labels.log` |
| 移动端触屏模拟 | **本轮模拟（非真机）** | 无横向溢出、拖动/返回可用；attribution 错位、aria 警告 | `compat/mobile-emulated.json`、`visual/local-mobile-*.png` |
| 生产只读烟雾 | **本轮实测（生产）** | 页面正常、X 面板独立、地图/AI 不存在 | `prod/prod-browser.json`、`prod/prod-mobile.json` |
| 本地 API 探针 | **本轮实测（本地 + 生产）** | 本地 AI hot 可用；生产 geo/ai 为 SPA fallback；本地 x 为 SPA fallback | `api/endpoint-probe.json` |

### 8.2 子系统回归结论

| 子系统 | 本轮核验结果 | 风险/备注 |
|---|---|---|
| Three.js 地球 | 加载、深空、太阳、云层、大气、昼夜、国家轮廓、热点正常；真实设备 240 FPS | WebGL 上下文丢失无兜底（AUD-04） |
| MapLibre 地图 | 五级 LOD、卫星/矢量/DEM/3D 建筑/标签/过渡/多国 fit 总体可用 | Tokyo fit（AUD-06）、标签双源（AUD-07）、attribution（AUD-08）、离线重试（AUD-09）、数据授权（AUD-02） |
| 全球头条/热点发现 | 生产与本地页面均可见；本地顶栏 StrictMode 显示“0 个频道”（接口返回 34 频道/352 条；生产显示 34 个频道） | AUD-11（仅开发态） |
| AI 精选 | 本地 `/api/ai/hot` 返回真实聚簇数据；`selection` 因 dummy key `pending`；`briefing/JPN` `no_data`；代码只写 `ai_*` 表，不覆盖原始新闻 | 生产无 AI 接口；真实 AI 生成质量、预算/熔断生产行为未验证；本地 AI 开关与预算保护未端到端用真实 Key 验证 |
| X 实时动态 | 生产独立 `x.db`、独立面板、独立声明；X 未进入新闻正文库/AI 精选代码路径；点击 X 不移动地球；状态 `ok`，预算 600/9000、余额 17,865、无空调用/冻结 hold | 生产为 TwexAPI 单供应商、30 分钟、9000/日，与旧文档/既定“XDataAPI + SocialData 双供应商”口径不符（AUD-14）；b9aa00a 部署后首个完整轮询窗口未观察 |
| 国家/省/市交互 | 埃及/日本/中国/美国/印尼/俄罗斯/斐济/新加坡既有截图与本轮本地操作基本正常 | Tokyo 省/都道府县 fit 缺陷；X Intelligence 旧 B4 的“点击事件地点自动聚焦地球”与最新“X 不得自动移动地球/叠加事件标记”要求冲突（AUD-15） |
| 用户设置/主题/侧栏 | 深浅主题切换截图正常；移动端面板展开/收起可用 | 移动端 attribution 错位；aria-hidden 焦点警告；真实手机未测 |
| 地图与新闻联动 | 点击国家进入地图、新闻筛选/面板展示可用（既有验收 + 本轮 Egypt/Japan 操作） | 本轮未对每个国家逐项验证新闻筛选准确性；地理归属校验只在既有验收覆盖 |
| 数据隔离（防回归重点） | 生产 X 表/代码与新闻库、AI 表隔离（只读源码 + 请求验证）；本地 AI 不写原新闻表（只读源码） | 本地无 X 代码、生产无地图/AI 代码，无法在单一环境验证“地图 + AI + X”同时运行；需合并后再做完整回归 |

### 8.3 回归重点风险清单（用户点名项）

| 风险点 | 当前判定 |
|---|---|
| X 数据进入新闻正文库 | 代码/生产运行层面未见；`x.db` 独立、面板声明独立；但本地/远端分叉导致合并后需重新验证 |
| AI 分析覆盖原始帖子 | 本地代码只写 `ai_analyses/ai_briefings/ai_calls`，未发现写回 `publications` 或 X 原始帖路径；真实 AI 链路未用真实 Key 端到端验证 |
| 地图交互影响新闻阅读状态 | 未专项测试；阅读态目前为服务端全局共享（AUD-03），任何访客的“标记已读”都会影响所有用户，属于产品级状态设计风险 |
| 双引擎重复创建/状态丢失 | 本地测试 3 次往返 + 快速进出稳定，`mapCreateCount=2` 不增长；生产无地图 |
| 事件提及国家被误认为发生地 | 既有 X Intelligence 归档有“仅提及国家不定位”截图；当前本地 main 无 X 代码，无法在本轮代码中复现；合并后必须重跑 |
| X 自动联动地球 | 生产 X 不移动地球（本轮实测）；但历史归档 B4 存在“点击日本事件地点聚焦地球”，与最新约束冲突，需产品确认并清理旧验收口径 |

---

## 9. 安全与预算风险

| 风险项 | 证据 | 等级 | 建议 |
|---|---|---|---|
| 无鉴权/无速率限制的写与耗资源端点 | `server/src/index.ts:215`（`POST /api/refresh-news`）、`:219`（`mark-channel-read`）、`:225`（`translate-titles`）、`:259`（`translate-article`）、`:403`（`exposure`）、`:472`（`track-view`）；`origin/main` 同结构；无 auth/rate-limit/Origin 校验 | P1（AUD-03） | 管理/触发类接口加共享密钥或会话鉴权；所有 POST 加 per-IP/全局限流、请求体上限、Origin/CSRF 校验；翻译接口加独立配额与缓存；`track-view` 去重/保留期/上限；`refresh-news` 加冷却与鉴权 |
| 全局共享阅读态 | `server/src/publications.ts:205-207` `markPublishedRead` 对共享 `vf_publications` 执行 `UPDATE ... SET unread=0`；`POST /api/mark-channel-read` 无鉴权 | P1（AUD-03） | 阅读态改为按用户/会话或客户端本地存储，至少不要让匿名请求修改全局状态；若保留全局状态需产品明确并限制写入 |
| 缺少安全响应头 | `api/security-headers.json`：`/` 与 `/api/*` 均无 CSP、HSTS、X-Frame-Options、X-Content-Type-Options、Referrer-Policy；`/` 为 `Cache-Control: no-cache`，API 为 `no-store` | P2（AUD-16） | 在服务端/边缘统一加 CSP（允许 MapLibre/Tile/WebSocket 来源）、HSTS、`X-Content-Type-Options: nosniff`、`frame-ancestors 'none'`、Referrer-Policy；验证地图瓦片/字体源未被 CSP 误伤 |
| 密钥与客户端暴露 | 客户端无 `process.env`；仅使用 `import.meta.env.DEV`（`origin/main:client/src/Globe.tsx:982,2345`）；X/翻译/代理等密钥仅在服务端引用；生产 bundle 未见 `TWEXAPI_KEY`/`XDATA_API_KEY` 字面量 | 正面结论 | 保持服务端注入；轮换 TwexAPI/XDATA/翻译 Key 前确认 Railway 变量与本地 `.env` 不进入 Git |
| `.env.example` 不完整 | `origin/main:.env.example` 仅 4 键（`PORT`、`DATABASE_PATH`、`REFRESH_INTERVAL`、`TRANSLATION_PROVIDER`）；代码引用 35 个环境变量（含 `TWEXAPI_KEY`、`XDATA_API_KEY`、`X_*`、翻译多供应商、代理、`GIT_COMMIT_SHA` 等） | P2（AUD-12） | 补齐 `.env.example` 分组（必填/可选/敏感）、默认值与说明；新环境部署与灾备按清单验收 |
| X 供应商与预算口径漂移 | 生产 `/api/x/status`：`provider:"twexapi"`、`intervalMs:1800000`（30 分钟）、`dailyCap:9000`、`balanceFloor:2000`、`balance:17865`、`dailySpent:600`、`emptyCallsLast24h:0`、`heldTotal:0`；`origin/main` 未发现 SocialData 字样；旧 X 验收报告称 XDataAPI/SocialData 双供应商、15 分钟、100/日、floor 100、余额 721.5→661.5 | P1（AUD-14） | 确认业务是否接受 9000/日预算与单供应商；补 SocialData 或修正架构文档；设置 50%/80%/100% 预算告警、429/余额保护与故障切换演练；确认 TwexAPI SLA/Key 轮换策略 |
| AI 预算保护仅本地存在 | 本地 `server/src/ai/config.ts`：分钟 2 / 小时 20 / 日 200 调用额度、熔断、缓存、并发 1、1500ms 间隔；生产无 AI 接口 | P2（仅在 AI 上线时生效） | AI 上线前必须在预生产用真实 Key 做预算边界/熔断/缓存命中测试，并接入告警；不得在未验证预算保护的情况下生产开启 AI |
| 自动部署与不可变版本 | 审计期间 `origin/main` 外部推送到 `b9aa00a` 后生产自动更新；`/api/health` 返回 build，但客户端资产哈希需另验；无 `railway.toml`（部署由 Railway 控制台配置） | P1（AUD-01） | 启用 main 分支保护与必须通过的 CI；生产部署改为手动审批/受保护环境；每次部署记录 commit + client bundle hash + 健康检查；禁止未评审本地分支直接推送 main |
| 数据库与迁移/备份 | `server/src/db.ts:9-16` 默认 `data/app.db`，WAL、外键开启、启动时事务执行 SQL 迁移；X 为同目录 `x.db`（`X_DATABASE_PATH` 可覆盖，否则取 `DATABASE_PATH` 同目录）；未找到自动备份脚本 | P1（生产准备，未验证项） | 确认 Railway Volume 挂载 `/app/data`；上线前做 `app.db`/`x.db` 备份恢复演练；迁移保证加法/向后兼容；准备回滚到上一镜像且保留 DB 的步骤 |
| 日志与监控 | 生产响应仅见 `Server: railway-hikari`；仓库未见 APM/错误监控配置证据（未检查 Railway 面板） | P2（AUD-13） | 接入前端错误上报与后端结构化日志/告警（5xx、瓦片失败率、X 预算、DB 磁盘、内存）；定义值班告警阈值 |
| 缓存策略 | `index.html` `no-cache`、API `no-store`（API 合理）；本地瓦片由浏览器缓存；生产无地图；外部瓦片无自建缓存 | P2（预生产） | 哈希静态资源设 immutable 长缓存；地图瓦片经自有代理/CDN 做合规缓存与限流；CI 校验 HTML 引用哈希 |
| CORS/CSRF | 生产响应无 `Access-Control-Allow-Origin`（同源默认）；无 Origin 校验，无鉴权 Cookie；简单跨站 `text/plain` POST 仍可能触发 `req.json()` 处理写接口 | P2（并入 AUD-03） | 写接口强制 `Content-Type: application/json`、Origin 校验、CSRF token 或鉴权；明确 CORS 白名单（若未来分离域名） |

---

## 10. 问题分级清单

> 说明：以下严重等级为问题优先级（P0 阻断、P1 上线前必须解决、P2 重要改进、P3 可迭代优化），与任务阶段 P0–P5 命名无关。每个问题均给出编号、模块、等级、代码位置、复现、证据、影响、根因、修复建议、回归方法。

### AUD-01 · P0 · Git/发布治理

- **所属模块**：版本管理、发布流程、生产一致性
- **严重等级**：P0（阻断上线）
- **文件路径与代码位置**：
  - 本地 `D:\polyglobe` `main` @ `32ff0a3`（AI 线）及未提交工作区；`client/src/map-engine/` 9 个文件未跟踪、`server/geo/admin1/` 251 个 JSON 及补充数据未跟踪
  - `origin/main` @ `b9aa00a`（无 `client/src/map-engine/`、无 `server/src/ai/`、无 `client/src/ai/`，有 11 个 X 文件）
  - `docs/POLYGLOBE-X-实时动态-生产上线验收报告.md`（过期）
  - 生产 `https://polyglobe.up.railway.app/`
- **复现步骤**：
  1. 在 `D:\polyglobe` 执行 `git status --short`、`git status --porcelain=v1 -uall`、`git rev-list --left-right --count HEAD...origin/main`；
  2. `git ls-tree -r --name-only origin/main` 检索 `map-engine`、`server/src/ai`、`server/src/x`；
  3. 只读请求生产 `/api/health`、`/api/geo/meta`、`/api/ai/selection`，并下载首页 HTML/JS 扫描 `maplibre`、`MapEngine`、`AI 精选`、`/api/ai/`；
  4. 对比 23:11 与 23:39 的 `/api/health` 返回。
- **真实证据**：
  - `docs/qa/production-audit/git/git-state.txt`、`git-state-refreshed.txt`、`working-tree-porcelain.txt`
  - `docs/qa/production-audit/prod/prod-bundle-scan.txt`、`prod-bundle-scan-latest.txt`、`index.html`、`index-latest.html`、`health-latest.json`
  - `docs/qa/production-audit/api/endpoint-probe.json`
  - 观测：`origin/main` `client/src/map-engine/` 0、AI 文件 0、X 文件 11；生产 `/api/geo/meta`、`/api/ai/selection`、`/api/ai/hot` 均为 `200 text/html` 2,136 字节；生产 `build` `892b7b0` → `b9aa00a`（审计期间外部推送自动部署）
- **用户影响**：当前没有同时具备地图、AI、X 的可发布提交；本地地图与 AI 无法按现有分支直接部署，合并时可能覆盖/丢失功能；生产已出现“审计期间自动变更”；旧文档误导验收。
- **根本原因**：地图引擎和 AI 在本地/未提交工作区演进，X 在独立分支合入 `origin/main`；生产由 main 自动部署；缺少统一 release 分支、提交边界和发布前校验。
- **建议修复方案**：立即冻结发布；由负责人基于 `origin/main` 建 `release/preprod-YYYYMMDD`，按批次选择性提交（地图引擎、admin1 数据、AI、文档分别提交，禁止 `git add -A`），将 X 能力合并进同一基线；补跑全量单测/E2E/TS/构建/dist 冒烟；停止 main 自动上生产，改为受保护分支 + 手动审批；更新或归档过期 X 文档。
- **回归测试方法**：在单一 release commit 上验证 `map-engine`、`server/src/ai`、`server/src/x` 三套测试全部通过；构建产物包含地图与 AI 且生产健康返回该 commit；`/api/geo/meta`、`/api/ai/hot`、`/api/x/status` 均返回正确 JSON 而非 SPA HTML；检查首页 bundle 的 maplibre/MapEngine 与客户端资产哈希。

### AUD-02 · P1 · 地图数据源与授权

- **所属模块**：地图数据/法务合规/服务可用性
- **严重等级**：P1（上线前必须闭环）
- **文件路径与代码位置**：
  - `client/src/map-engine/style.ts:103-156`（Esri/OpenFreeMap/AWS/NE2 源配置）
  - `client/src/assets/geo/ne_10m_admin_0_countries.geojson`
  - `server/geo/admin1/`（251 JSON）、`server/geo/countries.json`
  - `docs/qa/production-audit/api/tile-headers.json`
- **复现步骤**：
  1. 按第 6.1 节逐项核对数据源 URL、响应头与署名；
  2. 检查 `style.ts` 与仓库内是否存在逐数据源授权/版本清单；
  3. 检查 Esri/OpenFreeMap/AWS 生产条款与国内地图审图要求；
  4. 在大陆网络与生产域名验证各国边界/卫星/矢量/地形加载与 attribution。
- **真实证据**：`api/tile-headers.json`（Esri 200 JPEG max-age 86400 ACAO `*`；OpenFreeMap PBF 200 max-age 315360000 ACAO `*`；AWS Terrarium 200 PNG 44,536 字节，HEAD 无 cache-control/ACAO；NE2 relief 200 PNG max-age 315360000）；仓库中 `server/geo/` 仅见 `admin1/` 与 `countries.json`，无逐文件 LICENSE/SOURCE 清单；建筑高度抽样 `compat/building-labels.json`。
- **用户影响**：商业/生产使用 Esri 直接瓦片可能违反许可；OpenFreeMap 公共实例限流/变更会导致地图整片失效；中国边界审图不合规可能阻断上线；补充行政数据授权不明带来法律风险。
- **根本原因**：开发阶段直接引用公开瓦片服务；缺少数据 provenance/授权清单与生产备源/自建缓存。
- **建议修复方案**：法务/采购确认 Esri 授权或替换为有生产许可的影像服务（保留备用源与回退）；OpenFreeMap 自建缓存或签商业 SLA 服务并锁定 style 版本；AWS Terrarium 复核条款、验证生产 CORS/cache、准备备源；为 `server/geo` 每个补充数据补 LICENSE/SOURCE 清单；完成中国国界与审图专项确认；在 About/Attribution 面板完整展示 OSM/OpenMapTiles/Esri/Natural Earth/AWS 署名。
- **回归测试方法**：每次构建输出数据源清单与版本哈希；自动化检查所有 attribution 文案可见；模拟 Esri/OpenFreeMap 单源故障验证回退；记录各源 maxzoom 与 overzoom 边界；法务签字确认后归档条款快照。

### AUD-03 · P1 · 安全与后端接口

- **所属模块**：API 安全、状态一致性、成本控制
- **严重等级**：P1（上线前必须解决）
- **文件路径与代码位置**：
  - `server/src/index.ts:215`（`POST /api/refresh-news`）、`:219`（`POST /api/mark-channel-read`）、`:225`（`POST /api/translate-titles`）、`:259`（`POST /api/translate-article`）、`:403`（`POST /api/exposure`）、`:472`（`POST /api/track-view`）
  - `server/src/publications.ts:205-207`（`markPublishedRead` 更新全局 `vf_publications`）
  - `origin/main:server/src/index.ts` 同等路由（无鉴权/无限流）
- **复现步骤**：
  1. 阅读上述处理器，确认无 auth 校验、无 rate limit、无 Origin/CSRF 校验；
  2. 只读/本地环境对 `POST /api/refresh-news` 连续请求观察 202 排队/刷新触发；对 `mark-channel-read` 请求观察全局 `unread` 变化；对 `track-view` 发送记录观察 DB 写入；对 `translate-titles` 发送已验证条目观察翻译配额消耗；
  3. 检查生产响应头（`api/security-headers.json`）。
- **真实证据**：`server/src/index.ts` 行号；`server/src/publications.ts:205-207` 返回 `UPDATE vf_publications SET unread=0 ...`；`api/security-headers.json` 缺失 CSP/HSTS/X-Frame-Options/X-Content-Type-Options/Referrer-Policy。
- **用户影响**：匿名用户可反复触发新闻抓取/翻译消耗资源与费用、污染统计表或清空全站未读状态；缺少安全响应头增加 XSS/点击劫持/内容嗅探风险。
- **根本原因**：早期本地单用户产品假设，未引入鉴权/限流/安全中间件；阅读态按全局单用户设计。
- **建议修复方案**：为管理/触发/翻译接口加鉴权（服务端共享密钥或会话）；全局限流（IP + 全局令牌桶）+ 请求体大小上限 + `Content-Type`/Origin 校验；刷新接口做冷却与后台队列；`track-view` 限制字段长度/去重/保留期；阅读态改为按用户/会话或客户端保存；统一安全响应头与 CSP；不要修改生产 API Key。
- **回归测试方法**：新增接口安全测试（未授权 401/403、超限 429、非法 Origin 拒绝、巨体 413）；并发刷刷新/翻译验证只触发一次或受限；多用户/多会话验证阅读态互不影响；用安全头扫描器复查 `/`、`/api/health`、`/api/x/feed`。

### AUD-04 · P1 · Three.js 稳定性

- **所属模块**：Three.js/WebGL 渲染容错
- **严重等级**：P1（上线前必须解决）
- **文件路径与代码位置**：`client/src/Globe.tsx:574-576`（`new THREE.WebGLRenderer` 初始化处）；全仓无 `webglcontextlost`/`webglcontextrestored` 处理（仅 `liquid-glass/engine.ts:3115` 有监听）
- **复现步骤**：
  1. 打开本地开发版并等待地球到达；
  2. 通过 `WEBGL_lose_context.loseContext()` 使 Three.js canvas 上下文丢失；
  3. 观察画面与 UI；调用 `restoreContext()` 后拖动观察恢复。
- **真实证据**：`docs/qa/production-audit/compat/context-lost.json`、`context-lost-detail.json`；截图 `visual/context-before.png`、`visual/context-during.png`、`visual/context-lost-globe.png`、`visual/context-after.png`；Three.js canvas 828×806 丢失后整块变白、无提示；恢复后可重新渲染。MapLibre 丢失后自动恢复 `MAP_ACTIVE`、tileErrors 0（`context-map-during.png`、`context-map-after.png`）。
- **用户影响**：真实用户遇到 GPU 驱动重置、切后台、低端机内存压力时，地球区域白屏且无解释/恢复入口，看起来像页面损坏。
- **根本原因**：未监听 WebGL context lost/restored 事件，也未提供降级 UI 或重试路径。
- **建议修复方案**：在 `Globe.tsx` 注册 `webglcontextlost`（`preventDefault()`、暂停动画循环、标记不可用）与 `webglcontextrestored`（重建必要资源或重新初始化，恢复渲染）；无法恢复时显示明确提示与“重新加载”按钮，并保留新闻面板可用；同步验证 MapLibre 与 Three.js 双引擎切换时上下文状态。
- **回归测试方法**：在预生产用 `WEBGL_lose_context` 分别触发 Three.js / MapLibre 丢失与恢复，断言无未捕获错误、无永久白屏、提示可见、恢复后 FPS 与交互正常；至少在一台真实移动设备/低端 GPU 复测。

### AUD-05 · P1 · 真实设备与稳定性验证

- **所属模块**：性能/兼容性/长稳测试
- **严重等级**：P1（上线前必须补齐）
- **文件路径与代码位置**：测试证据 `docs/qa/production-audit/perf/`、`compat/mobile-emulated.json`；地图与响应式样式 `client/src/map-engine/map-engine.css`、`client/src/theme.css`、`client/src/arrival.css`
- **复现步骤**：
  1. 在真实 Windows Chrome 完成性能采样（已做）；
  2. 在 macOS Safari、iPhone Safari、Android Chrome、低端 GPU 设备执行同一套首屏/切换/缩放/拖动/切后台测试（未做）；
  3. 进行 ≥1 小时连续运行/反复切换与弱网/断网恢复测试（本轮仅 24s）。
- **真实证据**：`perf/recheck.json`、`perf/long-run-recheck.json`、`compat/mobile-emulated.json`；本轮仅 Windows 桌面有头 Chrome 真实设备；移动端为模拟；长时仅 24s；GPU 显存未测量；生产无地图故生产地图性能未验证。
- **用户影响**：Safari/iOS 可能因 WebGL 限制、内存、触控与 CSS 行为出现白屏/卡顿/布局错位；仅 24s 内存数据无法证明长稳；低端移动 GPU 帧率与瓦片内存可能显著差于 RTX 4060 桌面。
- **根本原因**：验收以 headless/桌面 + 模拟移动端为主，缺少多设备矩阵与长时浸泡测试。
- **建议修复方案**：建立真机测试矩阵（Windows Chrome/Edge、macOS Safari、iPhone Safari、Android Chrome 至少高中低各一台）；加入 1h+ 长稳与内存回归（JSHeap、DOM、节点、MapLibre tile 缓存、context lost、WebGL 内存估算）；弱网（Fast 3G/4G、丢包、离线恢复）测试；记录真实 FPS/p50/p95、瓦片数、错误日志；明确区分真机与模拟数据。
- **回归测试方法**：每次 release candidate 输出多设备测试表与原图/日志；门槛：无白屏、无持续内存增长、无重复引擎、低端机可交互、长稳无崩溃；不达门槛不打生产 tag。

### AUD-06 · P2 · 行政区 fit 算法

- **所属模块**：MapLibre 行政区定位
- **严重等级**：P2（预生产阶段建议修复）
- **文件路径与代码位置**：`client/src/map-engine/geo.ts:179-180`（`boundsFromGeometry`）、`geo.ts:222-270`（fit 计算）、`client/src/map-engine/MapEngine.tsx:705-720`（一级行政区 fit）
- **复现步骤**：
  1. 全球点击日本进入 MAP_ACTIVE；
  2. 点击东京都/东京都道府县（或调用行政区选择）；
  3. 观察 zoom、地图中心与东京主城位置。
- **真实证据**：`visual/local-desktop-japan-prefecture.png`；选中东京后 zoom 仍为 5.1，东京主城被顶到顶部栏附近，画面大部分是海；`server/geo/admin1/JPN.json` 东京含 20 个多边形，bbox 经度 138.92~153.99、纬度 24.21~35.88（小笠原诸岛/南鸟岛），包围盒约 15°×11.7°，中心落到约 30°N。
- **用户影响**：用户选“东京都”却看不到东京主城，像定位错误；对多岛/海外领地行政区普遍存在同类风险。
- **根本原因**：一级行政区 fit 直接使用整个 MultiPolygon 的全量 bbox；未按行政中心/人口/最大陆块选择主定位范围，也未限制离岛对 zoom 的拉伸。
- **建议修复方案**：为行政区 fit 增加策略：优先主多边形（最大面积或含行政中心/首府的多边形）计算 fitBounds；离岛作为可选上下文或设置最小 zoom 上限/中心权重；对中国省份、美国州、日本都道府县、印尼/菲律宾多岛国建立特例与数据校验；保持国家 fit 的完整 MultiPolygon 逻辑不受影响。
- **回归测试方法**：新增行政区 fit 单测（东京、广东省、加州、阿拉斯加/夏威夷、多岛省）断言目标 zoom/center 与主城可见；截图对比东京主城、省界完整性与用户可读性；确认国家层面印尼/俄罗斯/斐济不被误改。

### AUD-07 · P2 · 地图标签系统

- **所属模块**：MapLibre 标签/LOD
- **严重等级**：P2（预生产阶段建议修复）
- **文件路径与代码位置**：`client/src/map-engine/style.ts:670-693`（NE `admin1-label`）、`style.ts:720-745`（OpenMapTiles `place-state`）
- **复现步骤**：
  1. 进入美国国家级视野缩放至 zoom≈5；
  2. 统计可见标签层与文本语言；
  3. 切换中国（zoom≈5.2）与埃及（zoom≈5.4）对照。
- **真实证据**：`compat/building-labels.json`：USA zoom 5 同时存在 `admin1-label` 1 个中文（怀俄明州）与 `place-state` 7 个英文（Nebraska/Minnesota/Wisconsin/New Mexico/Kansas/Arkansas/Mississippi）；China zoom 5.2 仅 `admin1-label` 8 个中文、`place-state` 0；Egypt zoom 5.4 仅 `admin1-label` 17 个中文、`place-state` 0。同一 UI 下省名语言与覆盖不一致且存在冗余标签层。
- **用户影响**：美国州名中英混杂、同一级别行政区覆盖不均，部分州名缺失或重复/重叠，影响专业感与可读性。
- **根本原因**：Natural Earth Admin1 标签层与 OpenMapTiles `place-state` 同时启用，未统一语言/去重/优先级与碰撞策略。
- **建议修复方案**：二选一主标签源（推荐以统一 NE 中文/当地语言 GeoJSON 为主，或统一用 OMT 并发做统一转写），另一个层仅在主源缺失区域按优先级补充；建立统一 label registry：同一行政 ID 只渲染一次、按 zoom/优先级/碰撞/倾斜角显隐；统一中文与当地语言策略；补测试确保同名/多语言不重复。
- **回归测试方法**：抽样 USA/China/Egypt/Japan/Russia/Indonesia 各 zoom 级别，断言每个行政区标签唯一、语言策略一致、无碰撞遮挡重点城市；记录标签数量基线并纳入截图回归。

### AUD-08 · P2 · 移动端 UI/Attribution

- **所属模块**：MapLibre 移动端 CSS
- **严重等级**：P2（预生产阶段建议修复）
- **文件路径与代码位置**：`client/src/map-engine/map-engine.css:732-742`（≤720px compact attribution `position:fixed; bottom:calc(42vh + 12px)`）
- **复现步骤**：390×844 模拟或真机打开日本地图；展开新闻面板后点击“收起”；观察 attribution ⓘ 与展开文本位置。
- **真实证据**：`visual/local-mobile-japan.png`、`visual/local-mobile-japan-panel-collapsed.png`、`compat/mobile-emulated.json`；面板收起后（高度 354→51px）版权信息仍固定在 42vh 附近，展开时多行文本遮挡地图中部。
- **用户影响**：移动端版权信息悬浮在地图中部，既可能被误认为地图内容又遮挡路线/标签；折叠状态布局不自然。
- **根本原因**：用固定 `42vh` 补偿面板高度，未根据面板实际高度/折叠状态动态锚定，也未遵守安全区。
- **建议修复方案**：将 compact attribution 固定在可视地图容器右下/左下角（使用地图容器绝对定位或 MapLibre attribution 自定义位置），随面板状态/安全区动态调整；展开内容限宽/可滚动；为 iPhone notch 设 `env(safe-area-inset-*)`。
- **回归测试方法**：在 390×844、360×740、横屏、iPhone Safari/Android Chrome 真机验证展开/收起/展开版权文本任意状态下不遮挡关键交互、不溢出；截图对比并加 CSS 回归检查。

### AUD-09 · P2 · 离线与瓦片错误恢复

- **所属模块**：MapEngine 错误处理/网络恢复
- **严重等级**：P2（预生产阶段建议修复）
- **文件路径与代码位置**：`client/src/map-engine/MapEngine.tsx:589-619`（所有 MapLibre error 计入 tileErrors；satelliteFailed 状态）
- **复现步骤**：
  1. 本地进入 MAP_ACTIVE；
  2. CDP 设置 offline，等待告警；
  3. 点击告警“重试”，恢复 online；
  4. 强制卫星瓦片连续失败 3 次；观察 `tileErrors`/`errors` 计数与 `satelliteFailed`。
- **真实证据**：`visual/local-desktop-offline.png`、`visual/local-desktop-after-online.png`、`perf/recheck.json`；断网后记录 9 条 error（terrain-dem/openmaptiles）；恢复网络后告警消失、`online=true`，但 `tileErrors`/`errors` 不清零；卫星失败累计 3 次后 `satelliteFailed=true` 永久保持直到刷新；重试按钮实际执行整页 reload。
- **用户影响**：短暂断网后错误计数永久残留影响诊断/告警；卫星源短时抖动导致整段会话只能看低清回退；点击“重试”丢失当前地图视野/状态（整页刷新）。
- **根本原因**：未区分网络错误与单瓦片错误；无错误恢复/清零状态机；卫星失败无退避重试；重试实现借用页面 reload。
- **建议修复方案**：区分 `online/offline`、可恢复瓦片错误与持续失败；网络恢复时清理瞬时错误并重新加载失败瓦片；给卫星源增加指数退避（如 3 次退避后降级，后台每 N 秒/网络恢复时探测恢复）；重试按钮改为原地触发 `map.triggerRepaint()`/重新加载失败源并保留视图，不整页刷新；错误日志分类型上报。
- **回归测试方法**：模拟断网→恢复→重试全流程断言计数清零/告警消失/视野保持；连续失败卫星源后恢复验证自动恢复底图；模拟 5xx/超时/断网组合；检查控制台无未捕获异常。

### AUD-10 · P3 · 天文光照与渲染一致性

- **所属模块**：MapLibre 光照/3D 地形/Hillshade
- **严重等级**：P3（可不阻断预生产，建议迭代）
- **文件路径与代码位置**：`client/src/map-engine/MapEngine.tsx:511-527,551-561`（`style.load`/`moveend` 更新光照）、`client/src/map-engine/lighting.ts:55-101,140-157`（夜间补光 `#9db7dc`、polar 最大 178°、hillshade 仅方位角）
- **复现步骤**：
  1. 进入 MAP_ACTIVE 并保持不动或连续拖动 >30s，对比真实太阳位置与 MapLibre 光照方向；
  2. 设置当地夜间，观察光照与山体阴影；
  3. 核对 hillshade 是否随太阳高度角变化。
- **真实证据**：`solar/solar-check.json`（subsolarPoint/solarLightAt 数值正确）；源码显示光照只在 `style.load`+`moveend` 更新、夜间 `light.position` 从地平线下打光、`lighting.ts:153` 无高度角输入；`visual/local-desktop-dem-terrain-live.png`、`recheck-terrain.png` 展示夜间地形视觉正常但非真实月光方向。
- **用户影响**：长时间停留或拖动时昼夜/太阳光影与真实时间不同步；技术用户可能发现夜间从下方打光、山体阴影与太阳高度不符，削弱“真实地球”可信度。
- **根本原因**：为控制性能将天文更新绑定在 moveend；夜间补光为视觉可读性模拟；MapLibre hillshade API 仅传方位角。
- **建议修复方案**：增加低频（如每 10–30s 或相机静止后）太阳历元刷新，拖动期间节流更新光照不阻塞帧率；文档/UI 明确“夜间冷色为可读性补光，非真实月光”；将太阳高度角纳入 hillshade/方向光计算（或至少按昼夜高度衰减补光）；如要求真实月光则接入月球星历并单列验证。
- **回归测试方法**：单测继续覆盖二至二分及多小时经度漂移；连续拖动 30s 断言光照随历元在容差内变化；四季/高低纬昼夜截图；性能测试确认光照更新不引入长帧。

### AUD-11 · P3 · 本地开发 StrictMode 计数

- **所属模块**：顶栏频道计数（React 开发模式）
- **严重等级**：P3（仅本地开发显示问题）
- **文件路径与代码位置**：涉及频道计数动画 `useCountUp`（`client/src/` 组件计数 Hook；生产无此问题）
- **复现步骤**：本地开发（React StrictMode）打开首页，等待接口返回 34 频道/352 条，观察顶栏显示“0 个频道”；对比生产显示“34 个频道”。
- **真实证据**：`compat/compat-ui.json` 与本轮本地页面观测；接口返回 34 频道/352 条，生产页面显示 34 个频道。
- **用户影响**：仅影响本地开发/演示时的观感，可能误判频道数据未加载；不影响生产用户。
- **根本原因**：推断 `useCountUp` 首屏 effect 在 StrictMode cleanup 取消 rAF 后因 `prevRef === value` 不再启动动画，具体修复前需以单测验证。
- **建议修复方案**：在 effect 中当 `prevRef.current === value` 时仍重新调度 rAF，或使用 `useSyncExternalStore`/稳定动画封装；为计数 Hook 补 StrictMode 测试。
- **回归测试方法**：React 18 StrictMode 单测断言挂载后显示目标值；本地与构建后页面观察 34 频道。

### AUD-12 · P3 · 文档、配置与上线运行手册

- **所属模块**：文档/配置管理
- **严重等级**：P3（上线前至少补齐环境变量清单）
- **文件路径与代码位置**：`.env.example`（仅 4 键）、代码引用 35 个环境变量；`docs/POLYGLOBE-X-实时动态-生产上线验收报告.md`（过期）；`Dockerfile:18` 复制 `.env.example`；部署配置无 `railway.toml`
- **复现步骤**：对比 `.env.example` 与 `git grep process.env origin/main -- server/src scripts`；核对旧 X 报告与生产 `/api/x/status`；检查部署说明与数据源授权文档。
- **真实证据**：代码环境变量 35 个（含 `TWEXAPI_KEY`、`XDATA_API_KEY`、`X_POLL_INTERVAL_MS`、`TRANSLATION_*`、`DATABASE_PATH`、`X_DATABASE_PATH`、`GIT_COMMIT_SHA` 等），`.env.example` 仅 `PORT`、`DATABASE_PATH`、`REFRESH_INTERVAL`、`TRANSLATION_PROVIDER`；`prod/x-status-latest.json` 与旧报告数字不一致；`server/geo` 无来源清单。
- **用户影响**：新环境/灾难恢复时漏配环境变量会导致翻译、X、AI 或代理异常；运维/答辩引用过期文档产生错误结论。
- **根本原因**：迭代快，配置与文档未同步；缺少发布前文档检查。
- **建议修复方案**：补齐 `.env.example`（分组、必填/可选、默认值、敏感项占位）；更新 X 实时动态验收报告并明确历史版本；新增 `docs/DEPLOYMENT-RUNBOOK.md`（Railway 配置、Volume、健康检查、回滚、备份、监控、数据源授权清单、审图状态）；在 CI 加环境变量名与 `.env.example` 一致性检查。
- **回归测试方法**：在空白环境仅按 `.env.example` 启动服务，健康检查、X 状态、翻译健康端点均通过；文档链接与数字与最新生产 `/api/health`、`/api/x/status` 对齐。

### AUD-13 · P3 · 测试与可观测性可追溯性

- **所属模块**：QA/监控/CI
- **严重等级**：P3
- **文件路径与代码位置**：`docs/qa/production-audit/`、既有 `docs/qa/map-engine/`；生产响应头与日志
- **复现步骤**：检查本轮是否重跑完整 E2E/TS/build；检查仓库/响应是否存在 APM、错误上报、告警配置证据；检查既有 E2E 34 项报告与当前 commit 的绑定关系。
- **真实证据**：本轮地图单测 26/26、太阳单测 16/16 复跑；完整 E2E 34/34、TS、完整 build、dist 冒烟仅有既有验收记录，未绑定当前 release commit；生产响应未见 APM 标识，Railway 监控面板未验证；本地 `/api/publication-events` 404 因旧服务进程（本地环境问题，非生产）；本地控制台有 aria-hidden 警告。
- **用户影响**：无法用自动化证据证明合并后的候选版本通过全部 34 项；生产故障可能缺少告警与快速定位数据；验收记录与 commit 脱节。
- **根本原因**：缺少 release CI 门禁与统一证据归档机制；测试基于本地进程/临时环境。
- **建议修复方案**：CI 对 release 分支强制 unit/typecheck/build/E2E/冒烟；测试报告与 commit SHA 绑定归档；接入前端错误监控与后端结构化日志/关键指标告警（5xx、瓦片失败率、X 预算、DB 磁盘）；清理本地旧服务进程后复测 publication-events SSE。
- **回归测试方法**：在 CI 中跑通并从零构建产物启动服务完成 dist 冒烟；验证监控/告警模拟触发；每次 release 自动生成测试摘要与证据索引。

### AUD-14 · P1 · X 供应商架构与预算口径

- **所属模块**：X 数据采集/成本/文档一致性
- **严重等级**：P1（上线前必须确认，涉及费用与架构承诺）
- **文件路径与代码位置**：`origin/main:server/src/x/twexCollector.ts`、`server/src/x/collector.ts`、`server/src/x/xdata.ts`、`server/src/x/store.ts`；生产 `/api/x/status`；`docs/POLYGLOBE-X-实时动态-生产上线验收报告.md`
- **复现步骤**：
  1. 读取生产 `/api/x/status` 的 provider/intervalMs/budget；
  2. `git grep -i socialdata origin/main` 检查备用供应商实现；
  3. 对比旧 X 验收报告与当前代码/运行值；
  4. 检查 TwexAPI 采集预算常量与暂停逻辑（`dailyCap`/`balanceFloor`/`emptyLimit`/hold）。
- **真实证据**：`prod/x-status-latest.json`：`provider:"twexapi"`、`intervalMs:1800000`（30 分钟）、`dailyCap:9000`、`balanceFloor:2000`、`balance:17865`、`dailySpent:600`、`emptyCallsLast24h:0`、`emptyLimit:100`、`heldTotal:0`、`lastSuccessAt 2026-12-23T15:27:59Z`、`nextPollAt 15:57:59Z`；`origin/main` 中搜不到 `socialdata`；旧报告声称 XDataAPI + SocialData 双供应商、15 分钟、100/日、保护线 100、余额 721.5→661.5。
- **用户影响**：业务以为有双供应商兜底与低预算护栏，实际生产是 TwexAPI 单供应商、每日上限 9000 credits（当前余额 17,865，按当前频率约数日可消耗至保护线），且 `b9aa00a` 后首个轮询周期尚未完成验证；文档/答辩与事实不符。
- **根本原因**：X 采集架构在迭代中从 XDataAPI 切换到 TwexAPI，但 SocialData 备用实现未入库或未部署，预算参数与验收文档未同步。
- **建议修复方案**：产品/费用负责人确认 TwexAPI 单供应商与 9000/日、floor 2000、30 分钟是否符合预算与 SLA；若需双供应商，补齐 SocialData（或 XDataAPI 备用）实现与故障切换测试；增加预算 50/80/100% 告警、每日用量日报、Key 轮换预案；更新验收文档与前端文案，避免误导；在 b9aa00a 部署后观察至少一个完整轮询周期并记录。
- **回归测试方法**：单测覆盖余额保护线、dailyCap、emptyLimit、hold 超时/对账、429 退避；预生产注入低额度模拟值验证暂停与恢复；核对 `/api/x/status` 与文档/告警一致；恢复演练验证失败回退到备用 provider。

### AUD-15 · P2 · X Intelligence 旧联动与最新产品约束冲突

- **所属模块**：X Intelligence/地图联动/验收口径
- **严重等级**：P2（合并 X Intelligence 前必须处理）
- **文件路径与代码位置**：既有归档 `docs/qa/x-intelligence/B4-01-桌面-点击日本事件地点聚焦地球.png`、`docs/qa/x-intelligence/`；当前本地 `main` 无 X 代码，`origin/main` 只有 X 实时动态（无 AI 分析层）
- **复现步骤**：查看既有 X Intelligence B4 验收截图与说明；对照本轮最高优先级约束“X Intelligence 不得自动移动地球镜头、不得自动叠加事件标记、不得让 X 信息覆盖地球主体”；在当前本地分支搜索 `client/src/x`、`server/src/x`、AI 分析 X 代码。
- **真实证据**：既有 B4 截图显示点击事件地点使地球聚焦日本；本轮生产 X 面板实测不移动地球、无事件标记；本地 main 无任何 X 文件，`origin/main` 无 X Intelligence 分析/卡片代码；`docs/qa/x-intelligence/` 归档不代表当前任一分支可复现。
- **用户影响**：若按旧 B4 验收直接合并 X Intelligence，会违反最新“地图视觉优先、不自动移动地球、不叠加事件标记”的产品要求；若维护者误以为 X Intelligence 已在生产，会高估当前能力。
- **根本原因**：X Intelligence 在独立工作线验证，尚未与当前地图/AI 分支整合；最新产品约束更新后旧验收用例未废止。
- **建议修复方案**：产品确认 X 事件与地图的交互边界（默认不自动移动、不自动叠加标记；如保留手动“查看地点”需用户显式点击且可关闭）；合并时只保留独立 X 面板与独立数据源，不接 AI 分析写回新闻/地图；重写对应验收用例与截图；清理过期文档表述。
- **回归测试方法**：新增 E2E：打开 X 面板/点击 X 卡片后地球 camera 经纬度/zoom/state 不变、地图无自动 marker；检查 X 数据不进入新闻列表与 AI 表；X 面板可关闭且不遮挡地球主体；在合并后的 release candidate 上跑通。

### AUD-16 · P2 · 生产安全响应头

- **所属模块**：HTTP 安全基线
- **严重等级**：P2（上线前建议补齐，成本低）
- **文件路径与代码位置**：生产响应（Railway 边缘/`server/src/index.ts` 响应处理）；证据 `api/security-headers.json`
- **复现步骤**：对生产 `/`、`/api/health`、`/api/x/feed?limit=1`、`/api/globe-data` 发起 GET，记录响应头。
- **真实证据**：四者均无 `Content-Security-Policy`、`Strict-Transport-Security`、`X-Frame-Options`、`X-Content-Type-Options`、`Referrer-Policy`；`/api/*` 为 `cache-control: no-store`，`/` 为 `no-cache`；`Server: railway-hikari`。
- **用户影响**：缺少纵深防护，增加 XSS、点击劫持、MIME 嗅探与信息泄露面；上线地图后 CSP 需明确允许瓦片/字体源，否则可能阻断地图加载。
- **根本原因**：服务端未设置安全头。
- **建议修复方案**：服务端中间件统一设置 HSTS（含子域）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 或 CSP `frame-ancestors 'none'`、Referrer-Policy `strict-origin-when-cross-origin`；CSP 按实际源白名单（OpenFreeMap、Esri、AWS S3、self、wss 等）配置并先在预生产验证不阻断地图/字体/Worker；保持 API `no-store`。
- **回归测试方法**：自动化安全头断言；在启用 CSP 后跑完整地图 E2E（瓦片/Worker/WebGL/字体/图表）确认控制台无 CSP 报错；用 Mozilla Observatory/安全扫描复检。

---

## 11. 修复优先级

### 11.1 优先级排序

| 顺序 | 问题 | 等级 | 目标阶段 | 阻塞上线？ |
|---|---|---|---|---|
| 1 | AUD-01 发布基线、版本治理与自动部署控制 | P0（含 P1 发布治理） | 阶段 B 立即 | 是 |
| 2 | AUD-03 鉴权/限流/共享阅读态 + AUD-16 安全头 | P1/P2 | 预生产前 | 是（AUD-03）；AUD-16 一并完成 |
| 3 | AUD-04 WebGL 上下文丢失兜底 | P1 | 预生产前 | 是 |
| 4 | AUD-02 数据源授权/SLA/审图与备源 | P1 | 预生产前启动，生产前完成 | 是 |
| 5 | AUD-14 X 供应商与预算口径确认 | P1 | 预生产前 | 是 |
| 6 | AUD-05 真实设备矩阵与长稳 | P1 | 预生产阶段完成 | 是 |
| 7 | AUD-06 行政区 fit、AUD-07 标签统一、AUD-08 移动端 attribution、AUD-09 离线重试 | P2 | 预生产阶段 | 建议上线前 |
| 8 | AUD-15 X Intelligence 约束冲突、AUD-12 配置文档 | P2/P3 | 合并/上线前 | 合并前必须处理 AUD-15 |
| 9 | AUD-10 光照真实性、AUD-11 CountUp、AUD-13 监控/CI | P3 | 上线后迭代（CI/监控建议预生产前） | 否 |

### 11.2 阶段 B 建议执行批次（等待逐项授权）

1. **B0 发布冻结**：建立 `release/*` 分支，分批提交地图引擎、Admin1 数据、AI、审计脚本/证据与文档，解决与 `origin/main` X 的合并冲突；停止生产自动部署。
2. **B1 安全与稳定性**：AUD-03、AUD-16、AUD-04；补 `.env.example`（AUD-12）；建立 DB 备份/回滚演练。
3. **B2 数据与授权**：AUD-02 影像/矢量/DEM/行政数据授权结论与备源；如 Esri 未获授权，切换至已验证授权替代源或延期生产。
4. **B3 地图质量**：AUD-06/07/08/09 修复 + 视觉基准对比（不得破坏 P0 冻结参数）。
5. **B4 预生产验证**：独立 Railway 预生产环境、真实设备矩阵（AUD-05）、完整 E2E 34 项、长稳 ≥1h、弱网/上下文丢失/离线恢复/预算边界/回滚演练；更新所有验收文档（含 X 报告）。
6. **B5 生产评审**：逐项核对上线门槛清单后，才可讨论生产发布。

### 11.3 上线门槛清单（Go/No-Go）

- [ ] 单一 release commit 同时包含地图、AI、X，且本报告 P0/P1 全部关闭或有签字豁免。
- [ ] `pnpm/bun` 全套单测、TS 检查、完整 E2E 34 项、生产构建、dist 冒烟在 release commit 上全部通过并归档。
- [ ] 真实设备矩阵通过（Windows Chrome、macOS Safari、iPhone Safari、Android Chrome 至少各一台，含低端机）；≥1h 长稳无持续内存增长/崩溃。
- [ ] Esri/OpenFreeMap/AWS/OSM/Admin1 补充数据授权与署名清单完成；中国审图确认；生产备源与瓦片失败回退演练通过。
- [ ] 安全：接口鉴权/限流、全局阅读态修复、安全响应头、环境变量清单、密钥仅服务端验证通过。
- [ ] 稳定性：WebGL 上下文丢失有提示与恢复；离线/恢复/重试不清空视野且错误状态可恢复。
- [ ] 生产运维：Railway 独立预生产与生产配置、Volume、数据库备份/恢复、回滚镜像、监控告警全部验证。
- [ ] X：供应商/SLA/预算确认，至少一个完整轮询周期观察通过，预算告警触发演练通过；X 不自动联动地球的约束测试通过。
- [ ] 视觉：P0 基准参数未破坏，关键场景截图回归通过（全球、埃及、日本、中国、美国、印尼、俄罗斯、斐济、新加坡、移动端、深浅主题）。

---

## 12. 生产上线建议

### 12.1 最终回答

1. **POLYGLOBE 当前是否达到生产上线标准？**
   **否。** 当前生产只是旧版 Three.js 地球 + 新闻 + TwexAPI X 面板；地图引擎与 AI 精选仅存在于本地分叉工作区，且地图代码未跟踪；P0 版本治理与 P1 授权/安全/稳定性问题未解决，不具备生产发布条件。

2. **最大的三个风险是什么？**
   - **风险一：版本分叉与自动部署导致发布不可控。** 本地缺 X、远端/生产缺地图与 AI；地图引擎未跟踪；审计期间外部推送使生产从 `892b7b0` 自动变为 `b9aa00a`；没有单一可信候选提交。
   - **风险二：地图数据源授权、SLA 与合规未闭环。** Esri World Imagery 直接瓦片无生产授权；OpenFreeMap 公共实例无 SLA；AWS Terrarium 条款/缓存待确认；Admin1 补充数据缺逐文件来源清单；中国审图未完成。
   - **风险三：安全、稳定性与真机验证缺口。** 无鉴权写/耗资源接口与全局共享阅读态；Three.js WebGL 丢失白屏无兜底；仅 Windows 桌面真实设备验证，Safari/iOS/Android 与 >24s 长稳缺失；无安全响应头；X 生产为 TwexAPI 单供应商 9000/日，与旧文档/双供应商口径不一致。

3. **哪些问题必须在上线前解决？**
   `AUD-01`（P0）、`AUD-02`、`AUD-03`、`AUD-04`、`AUD-05`、`AUD-14`；同时补齐 `AUD-16` 安全头、`.env.example`/部署运行手册（AUD-12 必要部分）、生产 Volume/数据库备份恢复与回滚演练、以及完整 E2E/构建/真机验证。`AUD-06`/`AUD-07`/`AUD-08` 建议在预生产一起关闭，避免带着明显地图体验缺陷上线。

4. **哪些问题可以上线后继续优化？**
   `AUD-10`（光照刷新频率与真实月光/高度角阴影增强）、`AUD-11`（开发态 CountUp）、`AUD-12` 的完善型文档、`AUD-13`（监控与 CI 持续完善，但基础告警建议上线前具备）、`AUD-15` 的长期交互打磨（但合并 X Intelligence 前必须先确认不自动移动地球）。`AUD-06/07/08/09` 如确需压缩时间，可作为上线后首轮迭代，但需产品书面接受。

5. **是否建议进入 Railway 预生产部署？**
   **有条件建议进入独立预生产（Preprod），不建议直接部署当前生产。** 先在 `release/*` 上整合唯一候选提交并冻结自动上生产，完成 AUD-01/03/04 修复与全量测试，取得数据源授权/替代结论，再在 Railway 的独立预生产服务/数据库/卷上验收；只有预生产全部门槛通过并获明确授权后，才可讨论生产切换。

### 12.2 回滚与发布方案（建议稿，未执行）

- **发布前**：记录当前生产健康版本 `b9aa00a`、客户端 bundle 哈希 `index-C4PIr2xU.js`、数据库 `app.db`/`x.db` 备份路径；在 Railway 标记当前可回滚 deployment。
- **分支与提交**：基于 `origin/main` 创建 `release/preprod-YYYYMMDD`，按批次选择性提交（地图引擎、Admin1 数据、AI、脚本、文档分开 commit；禁止 `git add -A`）；推送后先部署预生产服务，不部署生产。
- **数据库迁移**：仅允许向后兼容的追加式迁移；部署前备份 `data/app.db` 与 `data/x.db`；迁移失败时回滚镜像并恢复备份文件；禁止删除/重建生产数据库。
- **发布门禁**：release commit 上全套单测/E2E/TS/构建/dist 冒烟 + 真机烟测 + 安全头/鉴权/上下文丢失/离线/回滚演练全部通过；经人工审批后在 Railway 手动部署生产。
- **回滚**：若健康检查失败、首页白屏、地图/AI/X 接口异常、5xx 或预算异常，立即在 Railway 回退到上一 deployment（`b9aa00a`），恢复上一版本资产，保留并检查新 DB 备份，不删除业务数据；回滚后复测 `/api/health`、`/api/geo/meta`（若上一版无则预期 404/SPA 不适用）、`/api/x/status` 与首页资源哈希。

---

## 13. 未能验证的项目

| 项 | 状态 | 说明 |
|---|---|---|
| macOS Safari 真实设备 | **未验证** | 无可用 macOS 设备 |
| iPhone Safari / Android Chrome 真机 | **未验证** | 仅有 Windows Chrome 390×844 DPR2 触屏模拟，不能等同真机；低端移动 GPU 未测 |
| GPU 显存精确占用 | **未测量** | 浏览器不暴露；仅可基于瓦片估算，本报告不把估算当实测 |
| >24s 长时间运行/内存泄漏 | **未验证** | 仅 0/12/24s 采样；需 ≥1h 长稳与切后台/网络切换 |
| 完整 E2E 34 项、TS 检查、完整生产构建、dist 冒烟 | **本轮未重跑** | 只有既有验收记录；本轮独立复跑地图单测 26 项、天文单测 16 项；完整 E2E 需在合并后的 release candidate 重跑 |
| 生产地图/双引擎性能 | **未验证** | 生产当前无地图引擎 |
| 本地 AI 真实生成链路（selection/briefing） | **未验证** | 本地使用 dummy key：selection `available:false pending`，briefing JPN `no_data`（newsCount 10, analyzedCount 0）；hot 使用真实聚簇数据但生产无 AI 接口；AI 预算/熔断/缓存生产行为未验证 |
| 翻译供应商真实质量/配额上限 | **未验证** | 未用真实付费 Key 做破坏性或高额度测试；仅代码审阅接口校验与输入限制 |
| Railway 项目/分支/环境变量面板 | **未验证** | 审计无法访问 Railway 控制台；只能通过生产行为与代码/文档推断；`.env.example` 与代码 35 个变量差异已确认 |
| 生产数据库迁移实际状态、Volume 挂载与备份恢复 | **未验证** | 代码显示 WAL+启动迁移与默认 `/app/data` 路径；Railway Volume/快照/恢复未实测 |
| 生产日志/APM/告警配置 | **未验证** | 未发现仓库内监控配置证据，Railway 面板不可读 |
| 生产 X 在 `b9aa00a` 部署后的首个完整轮询周期 | **未验证** | 23:39 健康已为 `b9aa00a`，最近成功轮询 15:27:59Z（部署前），next 15:57:59Z 尚未观察 |
| 生产 X 供应商故障切换（XDataAPI/SocialData） | **未验证** | `origin/main` 有 `xdata.ts` 模块但生产 provider 为 `twexapi`；无 SocialData 实现；未做故障注入 |
| 建筑真实高度精度 | **未验证** | `render_height` 抽样覆盖 100% 但是派生估计值，非测绘核验 |
| 补充 Admin1 数据逐文件授权来源 | **未确认** | `server/geo/admin1/` 251 文件，缺逐文件 LICENSE/SOURCE 清单 |
| OpenFreeMap 矢量 style maxzoom/更新频率/SLA 条款快照 | **未锁定** | style 远端托管；未做条款快照与版本锁定 |
| 中国国界/地图审图合规 | **未完成** | 需专项合规/审图流程确认，不能以“能访问 Natural Earth 数据”替代 |
| 跨域 CSRF/CORS 实际利用测试 | **未执行** | 仅确认无 ACAO/Origin 校验与安全头缺失；未做攻击性载荷验证 |
| 本地 `client/dist` 与当前工作区逐字节一致性 | **未验证** | 本轮未重新构建；仅扫描现有产物 |
| 生产 `b9aa00a` 部署后的 UI 重新截图 | **未重拍** | 生产客户端 bundle 哈希未变（`index-C4PIr2xU.js`），UI 截图取自 `892b7b0` 时段；X 状态接口已按 `b9aa00a` 复查 |
| 移动端“头条”抽屉 | **未验证成功** | 模拟点击后未确认抽屉展开；需真机与可访问性修复后复测 |

---

## 14. 证据索引

### 14.1 本轮审计证据（`docs/qa/production-audit/`）

| 目录/文件 | 内容 |
|---|---|
| `git/git-state.txt` | 审计起点 Git 状态原始快照：本地 `32ff0a3`、`origin/main` 旧跟踪引用 `892b7b0`、worktree、stash、`ls-remote b9aa00a`、工作区 diff 统计、87 未跟踪路径 |
| `git/git-state-refreshed.txt` | 23:39 刷新：`origin/main` `b9aa00a`、ahead 3/behind 5、`release/x-live` behind 3、map-engine 0/AI 0/X 11 |
| `git/working-tree-porcelain.txt` | 工作区详细变更清单 |
| `prod/index.html`、`prod/index-prod.js` | 审计开始时 `892b7b0` 的生产 HTML/JS 快照 |
| `prod/index-latest.html`、`prod/index-latest.js` | 23:39 生产 `b9aa00a` HTML/JS 快照（客户端 bundle 未变） |
| `prod/prod-bundle-scan.txt`、`prod-bundle-scan-latest.txt`、`prod/local-dist-bundle-scan.txt` | 生产/本地 bundle 关键词扫描 |
| `prod/health-latest.json` | 23:39 `/api/health`（build `b9aa00a`） |
| `prod/prod-browser.json`、`prod/prod-mobile.json` | 生产浏览器只读实测（hasMap false / hasAi false / hasX true、X 链接 95、独立声明） |
| `prod/x-status.json`、`prod/x-status-latest.json`、`prod/x-feed-sample.json` | 生产 X 状态（`892b7b0` 与 `b9aa00a` 时点）与 feed 抽样 |
| `api/endpoint-probe.json` | 生产 vs 本地 `/api/health`、`/api/x/*`、`/api/geo/meta`、`/api/ai/*` 探测 |
| `api/tile-headers.json` | OpenFreeMap style/PBF、Esri tile、AWS Terrarium、NE2 relief 只读响应头 |
| `api/security-headers.json` | 生产 `/`、`/api/health`、`/api/x/feed`、`/api/globe-data` GET 响应头（安全头缺失） |
| `perf/recheck.json`、`perf/recheck.log` | Windows 桌面有头 Chrome 有效性能复核（240 FPS 等、埃及/日本/新加坡/离线/上下文/移动端） |
| `perf/long-run-recheck.json`、`perf/recheck.log` | 0/12/24s 长时内存复核 |
| `perf/desktop-real-chrome.json`、`desktop-real-chrome.log`、`long-run.json` | 首次脚本原始数据（含被遮挡节流的 1 FPS 无效段，仅供参考，不用于性能结论） |
| `compat/unit-map.log` | 地图单测 26 pass / 0 fail / 1,405 expect |
| `compat/unit-solar.log` | 天文单测 16 pass / 0 fail / 36 expect |
| `compat/compat-ui.json`、`compat-ui.log` | 全系统 UI 兼容性/交互测试结果 |
| `compat/building-labels.json`、`.log` | 建筑高度抽样、标签层语言/覆盖抽样 |
| `compat/context-lost.json`、`context-lost-detail.json` | Three.js / MapLibre WebGL 上下文丢失与恢复详情 |
| `compat/mobile-emulated.json` | 390×844 DPR2 触屏模拟结果 |
| `solar/solar-check.json` | 二至二分/太阳高度/经度漂移数值核验 |
| `visual/*.png` | 27 张本轮审计截图（本地桌面各场景、本地移动端、生产桌面/X/移动端、上下文丢失前后/地图、主题、AI 热点、地形、3D 建筑、离线/恢复、Tokyo 偏心、attribution 错位等） |

### 14.2 可复现脚本（本轮新增，未提交）

- `scripts/qa/audit-production.mjs`：主流程本地/生产/性能/移动端/上下文/离线取证
- `scripts/qa/audit-recheck.mjs`：有头 Chrome `bringToFront` 有效性能复核与长时复核
- `scripts/qa/audit-compat.mjs`：UI 兼容性、标签/建筑抽样、移动端
- `scripts/qa/audit-solar.ts`：天文数值核验
- `scripts/qa/audit-data-supplement.mjs`：数据源/授权补充检查
- `scripts/qa/audit-context-loss.mjs`：WebGL 上下文丢失测试

### 14.3 既有验收产物（仍有效，但须区分口径）

- `docs/POLYGLOBE-双引擎地图升级报告.md`
- `docs/qa/map-engine/`：01–19 截图、`polyglobe-dual-engine-demo.webm`、`metrics.json`、日志
- `docs/POLYGLOBE-AI-精选层审计.md`、`docs/qa/ai-intel/`
- `docs/qa/x-production/`（对应旧生产版本，仅作历史归档）
- `docs/qa/x-intelligence/`、`docs/qa/x-validation/`（历史归档；B4 自动聚焦行为与最新约束冲突，见 AUD-15）
- `docs/POLYGLOBE-X-实时动态-生产上线验收报告.md`（**已过期**，待更新/归档）
- `docs/PHASE2-EARTH.md`（NASA 纹理尺寸/哈希/授权说明）

### 14.4 本地服务与审计边界说明

- 审计期间本地服务保持原状：端口 3000（PID 21044，临时库 `C:\Users\ZJJ\AppData\Local\Temp\polyglobe-b3-smoke\app.db`、`ENTRY_REFRESH=off`、dummy key）、5173（PID 25404，Vite 代理）、3210（PID 11028）均未停止或改动。
- 本地 `/api/publication-events` 返回 404 是因为 3000 进程早于该 SSE 路由启动（本地旧进程），生产控制台 0 error；本地 `/api/x/*` 返回 SPA fallback 2168 字节与本地 `main` 无 X 代码一致。
- 本地 StrictMode 开发态“0 个频道”属 AUD-11；生产显示 34 个频道。
- 本轮仅新增审计脚本与 `docs/qa/production-audit/` 证据/报告文档，未修改任何业务代码；`git fetch origin main` 仅更新远端跟踪引用。生产在 23:39 的版本变化系外部推送触发 Railway 自动部署，非本次审计操作。

---

**报告结论重申：阶段 A 只读审计完成；POLYGLOBE 当前不具备生产上线条件，不建议直接进入 Railway 生产部署。建议在完成发布基线整合、数据源授权/合规、安全与 WebGL 兜底修复后，先进入独立 Railway 预生产环境验收；所有阶段 B 修复等待逐项授权。**