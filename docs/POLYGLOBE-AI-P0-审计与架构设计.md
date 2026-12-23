# POLYGLOBE AI — P0 源码审计与升级架构设计

- 审计日期：2026-12-23
- 审计对象：`D:\polyglobe`（本地开发版，git HEAD `56192c6`，工作区干净）
- 方式：只读源码审计 + 基线测试 + 依赖/网络探针；本阶段不改动业务代码

## 1. 现有架构基线

| 层 | 现状 | 结论 |
|---|---|---|
| 前端 | React 19 + Vite 7 + @tanstack/react-query；`App.tsx`（127 KB，单组件）负责频道/详情/阅读/主题/翻译；`Globe.tsx`（139 KB，单 WebGL 组件）负责三维地球与深空观景（月球/太阳/星空/极光） | 复用 |
| 渲染 | Three.js `0.187`，`PerspectiveCamera(42°)`，相机距离 3.4–12（宽屏 fit=6，窄屏 fit≤12），俯仰钳制 ±66°；`SphereGeometry(RADIUS=2, 72×48)` + `MeshPhongMaterial` 经 `onBeforeCompile` 注入昼夜/夜灯/云影/海面反光/大气/开场揭示着色器；地球贴图 2k/4k/8k webp 按设备能力选档，另有法线 `relief-2k`、云层、VIIRS 夜灯、LRO 月面、SDO 太阳 | 复用，扩展拾取/细节层 |
| 交互 | 点选为**屏幕空间最近标记**（34 个频道标记/标签，非射线拾取，无国界多边形）；点击空白球面回 global；聚焦动画只改 `group.rotation`（400–1200ms），**不改相机距离**；拖动/惯性/捏合/滚轮缩放/质量三档/空闲停渲均已实现 | 需扩展 |
| 后端 | Bun `Bun.serve` 单进程（`server/src/index.ts` 一个 fetch 路由，约 30 个端点）；drizzle-orm + `bun:sqlite`；迁移为 `drizzle/00xx_*.sql` 顺序执行（当前到 0021） | 复用，新增路由与迁移 0022 |
| 新闻数据 | 34 频道（global + 33 国）；`getGlobeData()` 返回 `{version, asOf, channels[34], frozen}`；条目带五态 `readerState`、`publicationId`、`eventId/eventSize/eventSources`、`summary`、时间精度字段；`readPublished(id)` 可取已验证正文段落 | 复用为 RAG 语料 |
| 事件聚类 | `events.ts`：同脚本、48h 窗口、标题 token Jaccard≥0.45 的确定性聚合，已产出 `eventId` | 复用为候选，新增跨语言语义事件层 |
| 热点 | `hot.ts`：关键词词典 + `snapshot_history` 3h/21h 突发分数 + 浏览计数（`view_events`） | 复用为客观热度信号 |
| LLM | 仅 `explainGenerate.ts`（`EXPLAIN_ENABLED` 默认关，无 key 零生成）与翻译链 `TRANSLATION_API_*`（当前 `.env` 实际为 Groq `openai/gpt-oss-120b`） | 新增独立 AI 服务层 |
| 测试 | `bun test`：683 用例，基线 **680 pass / 3 fail**（3 个失败均为 `.env` 里已配置真实 key 后，原本"无 key 链路"断言的环境相关失败，属既有状态，非本次引入） | 记录基线 |

### 1.1 关键资产

- 地球贴图：`client/src/earth-{2k,4k,8k}.webp`、`relief-2k.jpg`、`clouds-2002*.webp`、`viirs-2016*.webp`；
- `client/public/tiles/l1..l3` 为遗留资产，因 `vite.config.ts` 设置 `publicDir: false` 且无代码引用，**当前未打包未使用**；
- `server/seed-snapshot.json`（435 KB）离线兜底快照；`data/app.db`（5 MB）已有近期快照与已验证正文。

### 1.2 主要缺口（对照升级任务书）

1. 点击国家只能命中 34 个标记点，无法点击任意陆地识别国家；无国界多边形；聚焦不缩放、无自适应距离、无边界高亮、无行政区。
2. 无统一 AI 服务层（流式 / JSON 校验 / 缓存 / token 统计 / 日志 / 多提供商）。
3. 无 AI 评分、可解释摘要、跨语言事件聚合、国家新闻精选、全球热点榜、AI 日报。
4. 无 RAG 问答与受控工具调用，AI 无法控制地球。
5. 地表最高 8k 全球贴图（约 4.4 km/px），近距离放大必然模糊，无局部高清补充。

## 2. 技术选型

### 2.1 GIS 数据（全部公共领域，本地落盘，运行时不依赖外网）

| 数据 | 来源 | 授权 | 用途 |
|---|---|---|---|
| 国家级多边形 | Natural Earth `ne_50m_admin_0_countries`（242 要素，2.94 MB） | Public Domain（naturalearthdata.com） | 点击识别、聚焦中心/范围/面积、边界高亮 |
| 一级行政区 | Natural Earth `ne_10m_admin_1_states_provinces`（38.8 MB） | Public Domain | 省/州/都道府县边界与名称（按国家懒加载） |
| 主要城市 | Natural Earth `ne_50m_populated_places_simple`（1251 个） | Public Domain | 国家/省级视角城市标签 |
| 高清影像 | NASA GIBS `BlueMarble_ShadedRelief_Bathymetry`（500m，EPSG:4326 WMTS，512px 瓦片） | Public Domain（NASA） | 聚焦国家时按需拼接的局部高清细节层，运行时在线拉取、失败静默回退 8k 底图 |

- 数据不引入 Turf.js 等运行时库：点在多边形、球面面积、包围盒/中心计算自实现（纯函数、可单测、零依赖）。
- 数据处理脚本 `scripts/prepare-geo-data.mjs`：坐标保留 2 位小数、Douglas-Peucker 简化、剔除极小碎岛（保底保留最大环），产出：
  - `client/src/geo/data/countries.json`（前端拾取 + 服务端同源副本 `server/geo/countries.json`）
  - `server/geo/admin1/<ISO>.json`（按国家拆分，HTTP 按需下发）
  - `client/src/geo/data/cities.json`
- 合规说明：Natural Earth 为公共领域；NASA GIBS 数据为 NASA 公共领域，界面标注「影像：NASA Blue Marble (GIBS)」。中国国界按 Natural Earth 原始数据呈现，界面注明数据源与"仅作新闻地理示意"。

### 2.2 AI 服务层（`server/src/ai/`）

- 统一接口：`aiChat()`（非流式，JSON 模式）与 `aiChatStream()`（SSE 增量）；提供方预设 openai / deepseek / gemini / anthropic / groq / openai-compatible，以 OpenAI Chat Completions 为统一协议（Anthropic 走 Messages 协议独立分支）。
- 配置：`AI_PROVIDER`、`AI_API_KEY`、`AI_API_BASE`、`AI_MODEL`、`AI_TIMEOUT_MS`、`AI_MAX_TOKENS`、`AI_REASONING_EFFORT`；未设 `AI_API_KEY` 时回退 `TRANSLATION_API_KEY/BASE/MODEL`（当前可用真实模型：Groq `openai/gpt-oss-120b`，已实测 JSON 模式 ~0.8s 返回）。
- 能力：超时中止、一次重试、zod 结构校验 + 一次修复重试、内容哈希缓存（SQLite `ai_cache`）、调用日志与 token 统计（SQLite `ai_calls`）、上下文裁剪（字符预算）。
- 绝不使用模拟响应：无 key / 调用失败时接口如实返回 `{available:false, error}`，前端显示不可用原因，不伪造 AI 内容。

### 2.3 数据表（`drizzle/0022_ai_intel.sql`，全部加法）

`ai_calls`（调用日志/token）、`ai_cache`（结果缓存）、`ai_analyses`（新闻分析结果）、`ai_events`（语义事件聚合）、`ai_briefings`（日报）。

### 2.4 三维地球升级点（增量改造 `Globe.tsx`，不替换 Three.js 引擎）

1. **国家拾取**：`Raycaster` 与球面求交 → 局部坐标 → 经纬度 → 50m 多边形 point-in-polygon；命中频道映射表则选中频道，未覆盖国家回调 `onCountryClick` 显示国家面板；海洋才回全球。
2. **聚焦动画**：`focusAnim` 增加起止距离插值，经纬度取最短路径，时长按角距离 + 缩放幅度自适应；国家面积/形状决定目标距离（俄罗斯/美国/印尼/日本/新加坡特判用包围盒球面跨度 + 中心点，跨日期变更线用球面角距，不用经度差）。
3. **边界高亮**：聚焦国家全部多边形外环 + 内环（洞）画 `LineSegments`（球面抬升 0.3%），随聚焦切换。
4. **行政区与城市**：相机距离 < 4.6 且已选国家时，拉取 `/api/geo/admin1/<ISO>` 绘制一级行政区线 + 名称精灵 + 主要城市点；再放大到省级（点击省份）显示该省信息面板。无省级新闻数据时明确说明，不把全国新闻定位到省。
5. **局部高清细节层**：聚焦国家时按包围盒选 3–9 块 GIBS 瓦片拼成局部纹理，贴合到 `RADIUS*1.0006` 的球面片（与地球同一套着色器 uniform，光照/昼夜一致），离开时卸载。
6. **视觉不回归**：保留开场动画、深空观景、日月、云层、夜灯、极光、质量三档、空闲停渲。

### 2.5 前端信息架构（新增，不改既有阅读链路）

- `client/src/geo/`：纯函数地理库（拾取、面积、跨度、频道映射、行政区缓存）。
- `client/src/ai/`：`AiAssistant`（悬浮助手条 + 流式对话 + 工具动作回调）、`AiInsightCard`（评分/摘要/事件对比/时间线）、`AiHotBoard`（全球/国家/分类热点榜）、`AiBriefing`（日报）。
- `App.tsx` 只做加法：引入 `AiAssistant`、详情卡内嵌 `AiInsightCard`、右栏新增 `AI 热点` 页签、顶栏新增 `AI 日报` 入口、Globe 新增 `geoFocus/highlightRings/admin1` 等 props。

## 3. 阶段里程碑（每阶段独立提交，可回滚）

| 阶段 | 交付 | 验收 |
|---|---|---|
| P0 | 本文档 | 审计结论 + 方案 |
| P1 | geo 数据脚本 + 拾取 + 聚焦缩放 + 返回全球 | 点击 7 个代表国家正确；动画平滑 |
| P2 | 边界高亮、行政区、城市、高清细节层、LOD | 省级边界/名称准确；放大清晰度提升 |
| P3 | AI 服务层 + 表 + 评分/摘要/去重/精选 API + 测试 | 真实模型调用、JSON 校验、缓存/统计 |
| P4 | RAG 助手 + 工具调用 + SSE + 面板 + 地球联动 | 自然语言指令驱动地球并引用来源 |
| P5 | 热点榜、日报、事件时间线、多信源对比 | 数据可追溯、口径分离 |
| P6 | UI 整合与移动端适配 | 桌面/移动布局正常 |
| P7 | 本地实测、截图、性能数据、测试报告、回滚说明 | 报告真实可复现 |

## 4. 红线（继承现有治理原则）

- 不生成虚假正文、不伪造来源链接、不把摘要标为全文；
- 摘要中的"关键事实"必须附带原文摘录引用并由服务端校验为提供材料的逐字子串，校验不过即剔除；
- 新闻正文按不可信数据包围，禁止其内嵌指令改变 AI 行为；工具调用参数严格白名单校验；
- 不改线上部署（不 push、不部署 Railway、不改生产库）。