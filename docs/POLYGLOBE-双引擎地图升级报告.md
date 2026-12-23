# POLYGLOBE — Three.js + MapLibre 双引擎地图系统升级报告（本地开发版）

> 日期：2026-12-23　范围：仅本地开发版本　状态：本地验收通过，**未部署 Railway、未修改生产版本、未 commit / 未 push**

## 0. 结论摘要

| 项目 | 结果 |
| --- | --- |
| 双引擎架构 | Three.js 保留全球球体；MapLibre GL JS 6.23.1 接管国家及以下尺度 |
| 四态状态机 | `GLOBAL → TRANSITION_TO_MAP → MAP_ACTIVE → TRANSITION_TO_GLOBE → GLOBAL` 已落地 |
| 端到端验收 | `scripts/qa/e2e-map-engine.mjs` **34/34 PASS**（含埃及/日本/中国/美国/印尼/俄罗斯/斐济/新加坡、LOD、新闻联动、故障回退、离线、移动端，以及新增的天空/大气、太阳光照、阿尔卑斯 DEM 地形、3D 城市建筑） |
| 单元测试 | `client/src/map-engine/map-engine.test.ts` **26 pass / 0 fail**（新增太阳直射点/光照方向/3D 建筑与天空样式测试） |
| 类型检查 | `bunx tsc --noEmit -p client/tsconfig.json` 通过（exit 0） |
| 生产构建 | `bun run build` 通过；`MapEngine` 懒加载 chunk、MapLibre worker、10m 国界 GeoJSON 均正确产出 |
| 构建产物验证 | 静态 dist + `/api` 代理，无 DEV 调试钩子，真实 UI「选埃及 → 滚轮放大」进入 MapLibre，国家级 LOD 正常（见 `docs/qa/map-engine/18-dist-build-map.png`） |
| 演示视频 | `docs/qa/map-engine/polyglobe-dual-engine-demo.webm`（约 37 MB，01:26，WebM VP9 1440×900） |
| 线上部署 | **未执行**。按任务要求，未经明确授权不得部署 Railway 或修改生产版本 |

---

## 1. 双引擎架构

```
┌──────────────────────────── 浏览器前端 ────────────────────────────┐
│  Three.js 全球引擎（Globe.tsx，保留既有能力）                         │
│  深空 / 球体 / 大气 / 云层 / 日月光照 / 昼夜 / 国家轮廓 / 新闻热点      │
│        │  点击国家 或 缩放接近阈值（onCountryActivate / onZoomNear）    │
│        ▼                                                             │
│  App.tsx 编排层（lazy 挂载 MapEngine + reduceMapEngine 状态机）        │
│        │  目标国家 ISO / 中心 / 包围盒 / 非对称留白                       │
│        ▼                                                             │
│  MapLibre GL JS 地图层（MapEngine.tsx，独立地图实例，不重复创建）        │
│  Globe / Mercator 投影 · 卫星/矢量底图 · 地形 · 10m 国界 · Admin1       │
│  道路/建筑/标签 · 新闻联动面板 · 行政区点击筛选 · 故障回退/离线提示        │
└──────────────────────────────────────────────────────────────────────┘
```

**关键模块（均未提交，位于工作区）**

| 文件 | 职责 |
| --- | --- |
| `client/src/map-engine/state.ts` | 四态状态机纯函数；过渡过程中收到反向指令只记 `pending`，避免动画期间重复初始化 MapLibre |
| `client/src/map-engine/geo.ts` | 经度最小覆盖弧、跨日期变更线、Mercator 中心平移与非对称 padding、`computeFitView`、`fitCountryOnProjection` 支持、`mercatorLat`、`lodForZoom` |
| `client/src/map-engine/geojson.ts` | Natural Earth 10m Admin0 标准化；Admin1 转 GeoJSON；`admin1LabelsToGeoJSON`（每省单点标签，解决离岛重复标签） |
| `client/src/map-engine/style.ts` | 40+ 图层的 MapLibre 样式；卫星/矢量/地形模式切换；统一来源与 attribution；`MAP_SOURCE_IDS` / `MAP_LAYER_IDS` |
| `client/src/map-engine/news.ts` | 新闻标记、省名检索词、`filterItemsByProvince`、`filterGlobalMentions`、`filterHotEvents` |
| `client/src/map-engine/lighting.ts` | 复用 `client/src/solar.ts` 的 `subsolarPoint` 计算太阳方向；生成 MapLibre `sky`（深空/大气/雾）与 `light`（定向光/环境光），同步 Hillshade 光源方向 |
| `client/src/map-engine/MapEngine.tsx` | 地图生命周期；worker URL（`?url`）；10m GeoJSON（`?url`）；自适应投影与精确 fit；行政区标签源；卫星失败回退；离线提示；移动端布局与 Attribution 收起；DEV 调试接口 |
| `client/src/map-engine/map-engine.css` | 地图 UI、顶栏、新闻面板、移动端 ≤720px 样式 |
| `client/src/map-engine/map-engine.test.ts` | 23 个纯函数单测（状态机/几何/GeoJSON/新闻/LOD） |
| `client/src/assets/geo/ne_10m_admin_0_countries.geojson` | Natural Earth 1:10m Admin0（约 13 MB，经 Vite 资源管线输出） |
| `client/src/Globe.tsx` | 双引擎 props（`onCountryActivate` / `onZoomNear` / `paused`）、暂停渲染、DEV 投影辅助 |
| `client/src/App.tsx` | 懒加载 MapEngine、状态机事件编排、进入地图后关闭旧 GIBS 局部贴片、返回全球流程 |
| `client/src/theme.css` / `client/src/arrival.css` | 地图/地球层叠与淡入淡出；修复开场动画误隐藏 `.globe-stage-layer` |
| `package.json` / `bun.lock` | 新增 `maplibre-gl@6.23.1` |

**边界保证**：本次未改动 `server/` 的业务逻辑、新闻采集、AI 精选、X 动态或数据库；地图页使用的仍是既有 `/api/geo/admin1/:code` 与前端已有新闻数据。新闻面板中的行政区筛选只基于标题/摘要文本提及，并已在 UI 中明确声明“不代表该地区没有事件”。

---

## 2. 状态机与平滑过渡

- **四态**：`GLOBAL`（Three.js 交互）、`TRANSITION_TO_MAP`（双图层交叉过渡）、`MAP_ACTIVE`（MapLibre 交互，Three.js 暂停渲染）、`TRANSITION_TO_GLOBE`（反向过渡）。
- **事件**：`ENTER` / `MAP_READY` / `LEAVE` / `GLOBE_READY` / `RESET`，均带 `requestId` 丢弃过期异步回调；过渡态反向请求只记 `pending`。
- **过渡实现**：点击/滚轮触发后，先计算目标国家包围盒与镜头，再懒挂载/唤醒 MapLibre；地图 `style.load`/`load` 后由 `App` 在 840ms 定时器确认 `MAP_READY`；图层按 opacity 交叉淡入淡出，Three.js 在地图接管期间通过 `paused` 停帧节省 GPU。返回时反向淡出并在 `GLOBE_READY` 后回到 `GLOBAL`。
- **实例复用**：全程只创建一个 MapLibre 实例（开发模式 React StrictMode 下 `mapCreateCount = 2` 为双挂载所致；往返全球后仍为 2，不随切换国家增长）。生产构建无 StrictMode 双挂载。
- **避免突兀跳转**：地图模式内切换国家时保存旧相机 → 计算目标视角 → 恢复旧相机 → `easeTo` 760ms；每轮进入的 `loadMs` 按本轮 `transitionStart` 重置，`fitMs` 对切换记 `SWITCH_FIT_MS`。
- **无黑屏/白屏**：交叉淡化依赖 `data-map-revealed` / `data-map-globe` 与 CSS 透明度，不卸载 Three.js 画布；`arrival.css` 已修复 `.globe-stage-layer` 被开场规则压至 0.001 的问题。

---

## 3. 空间氛围、太阳光照、DEM 地形与 3D 建筑（聊天记录 3.1 章节）

1. **MapLibre Globe 球体与深空大气**
   - `buildMapStyle()` 内置 `sky` 与 `light`；`sky-color` 卫星 `#01030a` / 矢量 `#020814`，`horizon-color` 深蓝，`horizon-fog-blend 0.48`，`fog-ground-blend 0.72`。
   - `atmosphere-blend` 随缩放变化：`zoom 0→1, 5→0.96, 8→0.78, 11→0.34, 13→0`：低缩放球缘可见深蓝大气散射与黑空背景，高缩放街区自动淡出不遮挡卫星/道路。
   - MapLibre 低缩放 Globe 模式（zoom 1.05，目标日本仍保留）可看到明显球体、弧形国界、海岸线、新闻热点与大气边缘（`19-maplibre-globe-atmosphere.png`）；全球空间视角仍由既有 Three.js 深空/云层/太阳月亮引擎承担，两者不叠加显示两个地球。
2. **统一太阳方向光照（与 Three.js 共用直射点）**
   - `lighting.ts` 直接复用 `client/src/solar.ts` 的 Meeus `subsolarPoint(date)`，计算任意地图中心处的太阳方位角/极角/高度角，生成 `LightSpecification`（`anchor:"map"`、暖白日光或冷色月光、定向光 + 环境光）。
   - `applySolarLighting()` 在样式就绪与每次 `moveend` 时调用：写入 `map.setLight()`，并把 `terrain-hillshade` 的 `hillshade-illumination-direction` 同步为太阳方位角，使 3D 建筑明暗面与山体阴影方向一致。
   - 实测埃及（约当地 12:00）太阳方位 240°、高度 4.9°（冬季午后低太阳）；日本约当地 19:30 时 `belowHorizon=true`，自动切为冷色月光（强度 0.22 / 环境光 0.68）；阿尔卑斯（当地上午）太阳高度 4.2°、方位 228.9°，山体阴影与受光面方向一致。
3. **真实 DEM 地形起伏**
   - `3D 地形` 开启 `terrain`（AWS Terrarium DEM，exaggeration 1.35）；在 zoom ≥ 3 且当前俯仰 < 10° 时自动 `easeTo({pitch:45})`，关闭时回正，让真实高程网格可见而非仅用颜色模拟。
   - 矢量底图提亮 landcover/水体/公园/居住区，Hillshade 在矢量模式增强至 0.72（卫星模式 0.34 保持影像清晰）。
   - 白天阿尔卑斯（zoom 6.4、pitch 45°）实测山脊、雪线、谷地与阴影起伏清晰（`06b-alps-terrain-daylight.png`）；日本夜间倾斜视角显示 Globe 弧面+黑空+夜间灯光风格（`06-japan-vector-terrain.png`）。
4. **3D 城市建筑（真实高度）**
   - `buildings-3d` 改为 `fill-extrusion`，`minzoom 12.6`，高度取 OpenMapTiles `render_height`（缺失才保守回退 6m），基座取 `render_min_height`；颜色按高度渐变（深蓝→冰蓝→亮白），开启 `fill-extrusion-vertical-gradient`、墙面/地面环境遮蔽（ambient occlusion）。
   - 顶部在 `zoom ≥ 11.6` 出现 `3D 视角` 按钮：点击 `easeTo({zoom ≥ 13.2, pitch: 50°, bearing: -18°})`，再点回正；支持用户右键拖动/触控倾斜。
   - 新加坡滨海湾实测 zoom 14、pitch 50°：`buildings-3d` 命中 1,693 个建筑要素，`render_height` 去重 195 种高度（1–305 m），真实塔楼体块清晰可见（`13b-singapore-3d-buildings.png`）。
5. **其他视觉增强**
   - 新增 `coastline-glow` 海岸线描边（OpenMapTiles `water` 边界，随缩放淡出），增强卫星/矢量模式海陆边界辨识度。
   - 卫星底图调色从偏暗改为 `saturation -0.12 / contrast 0.12 / brightness-max 0.98`，减少“灰暗模糊”观感；埃及、日本、新加坡地表更接近真实影像。
   - 既有国界高亮、省界虚线、选中省/州黄色高亮、新闻热点光晕与深空 HUD 全部保留，新增天空/光照不覆盖 UI 与标签。

## 4. 国家自动边界适配

1. **数据**：Natural Earth 1:10m Admin0（多边形 + 多岛 + 飞地），标准化为统一结构；覆盖弧中心处理跨日界线。
2. **包围盒**：`minimalLongitudeArc` 计算经度最小覆盖弧；`countryBoundsFromFeature` 保留覆盖弧中心，避免用简单经纬度平均值导致美国/俄罗斯偏航。
3. **非对称留白**：根据左右新闻面板、顶栏、底栏与屏幕尺寸计算 `padding`；`computeFitView` 在 Mercator 归一化空间平移中心，使包围盒视觉中心落入可用区域中心，而不是画布中心。
4. **投影策略**：`initialView.zoom < 2.7` 的大范围国家（中国、美国、俄罗斯等）切 Mercator 精确 fit；其余（埃及、日本、印尼、斐济、新加坡等）保持 MapLibre Globe 球面投影，并通过 `fitCountryOnProjection()` 用 `map.project` 迭代测量屏幕包围盒修正 center/zoom。
5. **跨日期变更线**：包围盒覆盖弧 + unwrap 中点，斐济与俄罗斯均通过“包围盒四角投影均落在可用区域内”的校验。
6. **小国/多岛**：`MAX_COUNTRY_FIT_ZOOM = 11.2` 防过度放大；新加坡 zoom 9.89、印尼多岛完整入框。

实测（1440×900，地图画布 828×806，左侧面板 302px）：

| 国家 | 投影 | zoom | center | 包围盒屏幕范围 (x0,y0,x1,y1) | admin1 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| 埃及 EGY | Globe 球面 | 4.80 | [27.44, 27.21] | [302,198,790,631] | 27 | 全入框 |
| 日本 JPN | Globe 球面 | 3.41 | [129.64, 36.42] | [302,204,790,622] | 47 | 全入框 |
| 中国 CHN | Mercator 平面 | 2.49 | [87.64, 38.15] | [302,225,790,605] | 32 | 全入框 |
| 美国 USA | Mercator 平面 | 1.51 | [-159.86, 54.02] | [302,244,790,586] | 51 | 全入框（跨日界线） |
| 印尼 IDN | Globe 球面 | 3.11 | [104.27, -1.50] | [303,314,787,516] | 33 | 全入框 |
| 俄罗斯 RUS | Mercator 平面 | 1.00 | [58.93, 35.83] | [302,81,790,383] | 86 | 全入框（跨日界线） |
| 斐济 FJI | Globe 球面 | 5.58 | [176.22, -16.92] | [302,91,790,740] | 5 | 全入框（跨日界线） |
| 新加坡 SGP | Globe 球面 | 9.89 | [103.72, 1.37] | [302,291,790,539] | 5 | 全入框，不超 maxZoom |

> 美国与俄罗斯因 Mercator 低缩放极点约束，视觉上偏画布上方，但包围盒四角均在可用区域内；`px` 数据已校验。

---

## 5. LOD、标签与新闻联动

- **LOD 五档**：全球级 → 国家级 → 省级 → 城市级 → 街道级，`data-testid="map-lod"` 实测依次返回 `全球级 / 国家级 / 省级 / 城市级 / 街道级`。
- **标签系统**：MapLibre symbol 图层自带碰撞检测与优先级；中文 + 当地语言字体栈；`admin1-labels` 独立 Point 源保证每个一级行政区只生成一个标签点，彻底解决 MultiPolygon 离岛导致“广东省”重复出现的问题；中国 32 个省级标签源全部为 Point，同名标签渲染数 1。
- **城市/道路/建筑**：OpenFreeMap Planet 矢量瓦片提供道路等级（高速/主干/次干/普通/街道步行）与建筑轮廓；新加坡 zoom 13.5 实测 `buildings-fill/buildings-3d` 命中 5 个要素、主干道路名 7 个。
- **新闻与行政区联动**：
  - 地图新闻面板分三页签：`国家新闻` / `全球提及` / `热点事件`，语义明确分开；
  - 点击行政区（如中国广东、美国加州）→ 高亮该省/州 + 地图自动定位省级视野 + 新闻面板切换为该省/州相关条目；无条目时显示文本筛选口径说明；
  - 点击新闻标记 → 地图定位到事件所在区域；
  - 仅对有可靠国家位置的数据生成国家级参考点；新闻省份筛选为“标题/摘要文本提及”，不冒充事件发生地。
- **旧版 GIBS 矩形贴片**：进入地图后不再请求 `/api/geo/detail/...`（实测 0 请求），原 Egypt 矩形贴片问题消失。

---

## 6. 地图数据源与授权说明

| 数据/服务 | 实际 URL | 用途 | maxzoom | 授权 / 商用条件 | Attribution | 更新与可用性说明 |
| --- | --- | --- | --- | --- | --- | --- |
| OpenFreeMap Liberty / Planet | `https://tiles.openfreemap.org/styles/liberty`、`https://tiles.openfreemap.org/planet` | 矢量底图：道路/建筑/地名/行政区 | 14（TileJSON） | OpenFreeMap 开源服务；底层数据 © OpenMapTiles、© OpenStreetMap contributors（ODbL 1.0，需署名与相同方式共享衍生数据库） | OpenFreeMap / © OpenMapTiles / Data from OpenStreetMap | 公共免费实例，未获得 SLA 或“无限调用”承诺；正式生产建议自托管或采购商业服务 |
| Esri World Imagery | `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}` | 高清卫星影像底图 | 19 | **仅本地开发验证**；生产/商用必须取得 Esri 相应许可或替换为有明确授权的影像服务；不得当作无限制公共瓦片使用 | Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community | 公共服务可能限流/变更；失败时自动回退地形晕渲 |
| AWS Terrain Tiles（Mapzen Terrarium） | `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png` | 3D 地形高程（terrarium 编码） | 15 | Mapzen Terrain Tiles 为开放数据（生产前复核 Mapzen/AWS Open Data 条款与署名要求） | Terrain: Mapzen terrain tiles (AWS Open Data) | AWS Open Data 托管，无 SLA；仅在开启 3D 地形时加载 |
| Natural Earth II relief（OpenFreeMap） | `https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png` | 卫星失败回退底图 / 地形晕渲 | 6 | Natural Earth 为 Public Domain；经 OpenFreeMap 托管分发 | Relief fallback: Natural Earth II · OpenFreeMap | 与 OpenFreeMap 同服务可用性 |
| Natural Earth 1:10m Admin0 | 本地 `client/src/assets/geo/ne_10m_admin_0_countries.geojson` | 国家边界、包围盒、fitBounds、高亮 | 矢量（无瓦片） | Public Domain | Boundaries: Natural Earth 1:10m (Public Domain) | 打包进前端，离线可用；约 13 MB |
| Natural Earth Admin1（本地缓存） | `server/geo/admin1/*.json` → `/api/geo/admin1/:code` | 一级行政区边界/标签 | 矢量 | Public Domain（Natural Earth Admin1）；部分缺失地区由既有本地缓存补充 | 随地图 attribution 展示 | 当前缓存 251 个文件；并非全球所有国家都有 Admin1 |
| Natural Earth 1:50m Admin0 兜底 | `server/geo/countries.json` | 旧版地球/国家标签兜底 | 矢量 | Public Domain | — | 既有数据 |
| 字体 glyphs | `https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf` | 中日韩及拉丁标签字形 | — | OpenFreeMap 字体服务，开源字体；生产前核对字体许可证与分发方式 | 包含在地图 attribution 中 | 公共实例，无 SLA |
| MapLibre GL JS | npm `maplibre-gl@6.23.1` | 地图渲染引擎 | — | BSD-3-Clause | — | 本地依赖 |
| Three.js | 既有依赖 | 全球三维地球 | — | MIT | — | 既有 |

**生产上线前必须复核**：Esri World Imagery 的商用授权；OpenFreeMap 公共实例的使用政策与稳定性；AWS Terrain Tiles 配额与条款；各国行政区与国界的官方合规要求（尤其是中国公开出版/展示地图的审图要求）；以及所有瓦片服务的更新频率与最大缩放级别是否满足上线 SLA。本次未获得任何供应商 SLA，不能把公共免费瓦片当作无限数据源。

---

## 7. 对原始截图问题的根因修复

| 现象 | 根因 | 修复 |
| --- | --- | --- |
| 埃及矩形贴片 | 旧 `globeGeoLayer.ts` 把 GIBS 瓦片贴到经纬度 bbox 网格，且 UV 写错，造成清晰矩形块与底图不一致 | 进入地图后关闭旧 GIBS 细节层；高缩放统一由 MapLibre 卫星/矢量瓦片渲染；实测旧 `/api/geo/detail/` 请求数 0 |
| 卫星影像模糊/像素化 | 旧局部贴片分辨率有限且过曝放大 | 改用 Esri World Imagery 18/19 级瓦片 + OpenFreeMap 矢量；MapLibre 原生 overzoom 与抗锯齿；街道级实测清晰道路/建筑 |
| 地图纹理与国界不一致 | 局部贴片与球面纹理投影不同源 | 国界改用 Natural Earth 10m GeoJSON 作为 MapLibre 矢量层，与底图同投影渲染 |
| 日本/埃及风格不一致 | 埃及走旧 GIBS 局部，日本走另一套旧层 | 所有国家统一进入同一 MapLibre 样式与底图模式 |
| 行政区标签密集重叠/重复 | MultiPolygon 逐面片排版 + 多渲染层重复绘制 | `admin1-labels` 每省单点源；仅由一个 symbol 图层绘制；MapLibre 碰撞检测 + 优先级；缩放阈值控制显隐 |
| 放大后缺真实地理细节 | 旧地球只有低清纹理 | 接入矢量道路/建筑/地名 + 3D 地形 + 19 级卫星影像 |
| 全球↔地图不连续 | 没有独立地图状态机，只有球体缩放 | 四态状态机 + 交叉淡化 + 镜头参数同步 + 预加载 + `paused` 停帧；无黑屏/白屏/双地球 |
| 开场整页黑屏（调试中发现） | `arrival.css` 规则误伤新地图层 `.globe-stage-layer` | 选择器排除 `:not(.globe-stage-layer)` |
| 移动端 Attribution 遮挡地图 | MapLibre 初始 `maplibregl-compact-show` 展开 | 移动端（≤720px）初始化时收起，仅保留 ⓘ 按钮，点击可展开完整署名；桌面保持完整署名可见 |

---

## 8. 测试与性能记录

### 8.1 命令与结果

| 检查 | 命令/脚本 | 结果 |
| --- | --- | --- |
| 类型检查 | `bunx tsc --noEmit -p client/tsconfig.json` | 通过 |
| 单测 | `bun test client/src/map-engine/map-engine.test.ts` | 26 pass / 0 fail / 1405 expect() |
| E2E | `bun scripts/qa/e2e-map-engine.mjs` | **34/34 PASS**，`main errors: []` |
| 生产构建 | `bun run build` | 通过（4.50s；`MapEngine` chunk 1,051.67 kB / gzip 283.02 kB） |
| 构建产物验证 | `bun scripts/qa/smoke-dist-map.mjs`（配 `preview-server.mjs`） | 通过，真实 UI 点击/缩放进入 MapLibre，无 DEV 钩子依赖 |

日志与指标：`docs/qa/map-engine/e2e-run.log`、`metrics.json`、`unit-test.log`、`build.log`、`dist-smoke.log`、`video-record.log`。

### 8.2 端到端覆盖（34 项）

1. 初始 GLOBAL，MapLibre 未创建
2. 埃及：真实点击 Three.js 地球进入 `MAP_ACTIVE`
3. 埃及：完整放入可用区域（左面板之外）
4. 埃及：加载 27 个一级行政区
5. 埃及：高清卫星底图，无矩形贴片
6. 进入地图后旧 GIBS 贴片请求数为 0
7. 地图 → 全球：状态回 GLOBAL、地球层恢复可见
8. 日本：自动 fitBounds 且不重建 MapLibre
9. 日本：47 个都道府县
10. 日本：矢量底图切换成功（卫星层隐藏）
11. 日本：3D 地形开启（Terrarium DEM + 倾斜镜头 + 深空天空 + 太阳光照；pitch 45°）
12. 阿尔卑斯：白天真实 DEM 地形起伏与太阳方向光照（倾斜镜头，太阳高度 4.2°、方位 228.9°）
13. 日本：省级视野显示都道府县边界与标签（zoom 5.25，渲染 12 个标签）
14. 中国：完整适配 + 32 个省级行政区
15. 中国：点击行政区高亮并筛选新闻面板（广东）
16. 行政区标签去重：中国 32 个 Point 源，同名标签渲染数 1
17. 中国：点击行政区自动定位省级视野（zoom 5.51）
18. 新闻联动：国家新闻/全球提及/热点事件三页签语义分开
19. 美国：州级行政区展示与全境适配（51 个）
20. 美国：选中加州后州级视野（zoom 5.1）与州界/州名
21. 印度尼西亚：多岛完整适配（33 个省级）
22. 俄罗斯：大范围/跨日期变更线适配（86 个）
23. 斐济：跨日期变更线正确适配
24. 新加坡：小国自适应缩放（zoom 9.89，不超 maxZoom）
25. 新加坡：街道级缩放展示道路/建筑（zoom 13.5，`LOD=街道级`，建筑要素 10、主干道路名 7）
26. 新加坡：3D 城市视角显示真实高度建筑体块（pitch 50°、bearing -18°、1,693 个 3D 建筑要素、195 种不同 `render_height`、1–305 m）
27. LOD 五档随缩放自动切换
28. 地图内滚轮缩放生效（13.5 → 14.19）
29. 地图↔全球往返复用同一实例（`mapCreateCount` 2 → 2）
30. MapLibre Globe 球体与深空大气层（zoom 1.05，球缘/天空/`atmosphere-blend`/深空配色）
31. 卫星瓦片失败：回退地形晕渲 + 告警 + `satellite` 图层隐藏
32. 网络离线：显示错误提示且不崩溃
33. 移动端 372×716：底部新闻面板布局与地图可用区域自适应、Attribution 已收起
34. 移动端：触屏可操作并返回全球视角

### 8.3 性能快照（1440×900，Chrome headless + ANGLE D3D11，本地服务）

| 指标 | 实测 |
| --- | --- |
| 首轮 Egypt loadMs / fitMs | 1629 ms / 1503 ms |
| 日本 loadMs / fitMs | 1508 ms / 1503 ms |
| 全流程性能快照（稳定后） | `loadMs 1509 / fitMs 1504`；tileCount 1862；tileErrors 0；errors 0；fps 229；memoryMB 157.3 |
| 埃及 tiles / memory | 89 / 165 MB |
| 中国 tiles / memory | 350 / 315.5 MB |
| 印尼 tiles / memory | 799 / 132.8 MB |
| 俄罗斯 tiles / memory | 831 / 170 MB |
| 新加坡全境 tiles / memory | 1354 / 148.1 MB |
| 移动端（372×716） | loadMs 1677 / fitMs 1504，fps 224.9，memory 165.3 MB，tiles 84，tileErrors 0 |
| 主进程 console/page 错误 | `[]` |

> FPS 240 为 headless Chrome 下 requestAnimationFrame 测量口径，不等同于真实显示器刷新率；内存来自 Chrome `performance.memory`（仅 Chromium），不代表全平台。移动端为 372×716 视口 + 触屏模拟，不是实体手机。

### 8.4 验收截图索引（`docs/qa/map-engine/`）

- `01-global-threejs.png` 初始 Three.js 全球视角
- `02-egypt-map-active.png` 埃及地图激活（卫星 + 省界 + 新闻面板）
- `03-back-to-global.png` 返回全球
- `04-japan-map-active.png` / `04b-japan-prefectures.png` 日本全境与省级视野
- `05-japan-vector-basemap.png` / `06-japan-vector-terrain.png` 矢量底图与 3D 地形（夜间 Globe 弧面+黑空）
- `06b-alps-terrain-daylight.png` 阿尔卑斯白天真实 DEM 地形（倾斜 45°，山体受光/阴影）
- `07-china-province-guangdong.png` 中国广东选中 + 单一省标签 + 道路城市
- `08-usa-states.png` / `08b-usa-california-state.png` 美国全境与加州州级
- `09-indonesia-archipelago.png` 印尼多岛
- `10-russia-wide.png` 俄罗斯跨日界线全境
- `11-fiji-antimeridian.png` 斐济跨日界线
- `12-singapore-small-country.png` 新加坡小国自适应
- `13-singapore-street-level.png` 新加坡街道级（zoom 13.5）
- `13b-singapore-3d-buildings.png` 新加坡滨海湾 3D 城市视角（pitch 50°、真实高度建筑）
- `14-japan-after-roundtrip.png` 往返全球后再入日本（实例复用）
- `15-satellite-failure-fallback.png` 卫星失败回退地形晕渲
- `16-network-offline-alert.png` 网络离线提示
- `17-mobile-japan.png` 移动端日本地图（Attribution 已收起为 ⓘ）
- `18-dist-build-map.png` 生产构建产物经真实 UI 进入埃及地图
- `19-maplibre-globe-atmosphere.png` MapLibre Globe 球体与深空大气层（zoom 1.05）

### 8.5 演示视频

`docs/qa/map-engine/polyglobe-dual-engine-demo.webm`（约 37 MB，01:26，1440×900，Playwright recordVideo 录制，WebM VP9 25fps）

内容顺序：Three.js 全球 → 点击埃及交叉过渡 → 返回全球 → 点击日本 → 矢量底图 → 3D 地形（自动倾斜/夜间 Globe 弧面与深空大气）→ 日本省级视野 → 返回 → 意大利阿尔卑斯白天真实 DEM 地形（山脊/雪线/太阳方向阴影）→ 中国全境 → 新加坡小国适配 → 滨海湾 3D 城市视角（真实高度建筑体块）→ 街道级 zoom 13.5 → 返回全球。

---

## 9. 已知问题与边界

1. **生产影像授权未解决**：Esri World Imagery 当前仅用于本地开发验证；上线 Railway/生产前必须取得 Esri 许可或替换为有明确授权的影像供应商，否则不能把该 URL 当生产数据源。
2. **公共瓦片无 SLA**：OpenFreeMap、AWS Terrain Tiles、OpenFreeMap fonts 均为公共/开源基础设施，未签订 SLA，也没有“无限调用”承诺；正式上线前应做配额评估、缓存/自托管或商业采购。
3. **地图数据合规**：Natural Earth 国界为国际通用参考数据，若面向中国大陆公开提供服务，需评估测绘/地图审图及标准地图要求。
4. **低缩放 Mercator 视觉偏移**：美国/俄罗斯因 Mercator 在低缩放受极点约束，国家整体视觉靠上；已通过包围盒四角投影验证全部落在可用区域，后续若需要视觉居中可改用 Globe 投影迭代 fit 或 Web 墨卡托局部裁剪。
5. **开发模式实例计数**：React StrictMode 导致开发环境 `mapCreateCount=2`（双挂载一次），往返不增加；生产构建不含 StrictMode 双挂载（已通过 dist 冒烟验证功能，未单独插桩计数）。
6. **Admin1 覆盖有限**：`server/geo/admin1/` 当前 251 个缓存文件，并非全球所有国家都有省级数据；缺失国家会只显示国界/道路/标签，面板不报错。
7. **新闻省份筛选口径**：仅按标题/摘要文本提及匹配，不是事件真实发生地推断；UI 已提示“不代表该地区没有事件”。对于无文本提及的行政区显示 0 条是预期行为。
8. **瓦片加载瞬态**：快速缩放或跨洋跳转时会出现短暂未加载方块（网络请求取消/排队），这是瓦片地图常态；离线或服务失败时有明确告警与回退，不白屏。极端弱网下建议后续加入瓦片重试退避与骨架提示。
9. **包体较大**：`MapEngine` chunk 约 1.05 MB（gzip 283.0 KB），10m 国界 GeoJSON 13.3 MB；均为懒加载/按需请求，不阻塞首屏，但生产建议开启 Brotli、评估简化版 50m 全局层 + 10m 聚焦加载。
10. **测试范围**：仅 Chromium（Windows headless + ANGLE D3D11）自动化验收；未做 Firefox/Safari、实体 iOS/Android、真实弱网长时间稳定性测试。
11. **卫星回退质量**：回退层为 Natural Earth II 低分辨率地形晕渲，仅保证不白屏和可读性，不冒充高清影像。
12. **调试脚本**：`scripts/qa/debug-*.mjs`、`smoke-visual.mjs` 等为排查/预览过程临时文件，不属于交付物，可按需清理。
13. **光照随时间与地点变化**：MapLibre 光照与 Three.js 共用真实 UTC 太阳直射点，因此日本当地 19:30 的地形/矢量截图会呈夜间月光冷色，这是真实昼夜结果而非显示故障；如需白天查看日本地形，可调整系统/浏览器时间或查看夜间 Globe 弧面视角。夜景下矢量地形对比度低于白天，阿尔卑斯白天截图（`06b`）用于展示 DEM 细节。
14. **3D 视角按钮的显示阈值**：`3D 视角` 按钮在 `zoom ≥ 11.6` 才出现（城市/街道级）；用户也可以直接右键拖拽或触控倾斜地图。建筑高度依赖 OpenMapTiles `render_height`，无高度数据的建筑以 6m 保守回退，不代表真实楼高；若 `hide_3d` 标记则只保留轮廓不拉伸。
15. **性能与 GPU**：开启 3D 地形 + 高缩放 3D 建筑 + 3D 视角会显著增加瓦片/几何渲染开销（实测新加坡 3D 视角约 1,693 个建筑要素，全流程 1,862 个瓦片事件、内存 157.3 MB、FPS 229 headless）；低端集成显卡和移动端真实设备尚未测试，生产前需评估按设备能力降级（关闭地形/3D 建筑或降低 DPR）。

---

## 10. 本地运行与复验

前置：Node/Bun 环境、本地后端（默认 `http://localhost:3000`）与 Vite 开发服务（`http://localhost:5173`，`/api` 代理到 3000）。**不要读取 `.env` 或在报告中输出密钥。**

```powershell
# 1) 安装依赖（如尚未安装）
bun install

# 2) 启动本地后端（按项目现有方式配置环境；本任务未改后端）
#    例如已有 dev 脚本：bun run dev

# 3) 启动前端开发服务（默认 5173）
bunx vite --config client/vite.config.ts --port 5173

# 4) 复验
bunx tsc --noEmit -p client/tsconfig.json
bun test client/src/map-engine/map-engine.test.ts
bun scripts/qa/e2e-map-engine.mjs

# 5) 生产构建与本地产物验证
bun run build
bun scripts/qa/preview-server.mjs     # 终端 A，http://localhost:4173
bun scripts/qa/smoke-dist-map.mjs     # 终端 B

# 6) 重新录制演示视频
bun scripts/qa/record-map-demo.mjs
```

---

## 11. Git 提交与回滚方案（**尚未执行**）

### 11.1 当前仓库状态

- 分支：`main`；HEAD：`32ff0a3 feat(ai): add AI selection pipeline and insight cards`
- 工作区同时包含此前未提交的 P1/P2、AI 精选、X 模块改动，以及本次双引擎地图改动；`App.tsx`、`Globe.tsx`、`theme.css`、`package.json`、`bun.lock` 等文件为**混合改动**，不能直接 `git add -A`，否则会顺带发布无关工作。
- 因此本任务**没有执行提交**，只提供方案；提交前需确认是否授权本地 commit，以及是否接受将混合文件按 hunk 拆分。

### 11.2 建议提交范围（按文件拆分）

**A. 地图专属新文件（可整文件暂存）**
- `client/src/map-engine/`（全部）
- `client/src/assets/geo/ne_10m_admin_0_countries.geojson`
- `client/src/map-engine/map-engine.test.ts`
- `scripts/qa/e2e-map-engine.mjs`、`scripts/qa/preview-server.mjs`、`scripts/qa/smoke-dist-map.mjs`、`scripts/qa/record-map-demo.mjs`
- `docs/qa/map-engine/`（截图、视频、日志、metrics.json）
- 本报告 `docs/POLYGLOBE-双引擎地图升级报告.md`

**B. 混合文件（必须 `git add -p` 按 hunk 选择，只挑地图相关变更）**
- `client/src/App.tsx`：仅 `map-engine` 懒加载、状态机编排、`enterCountryMap`/`leaveMap`、关闭旧 GIBS 局部层
- `client/src/Globe.tsx`：仅双引擎 props（`onCountryActivate/onZoomNear/paused`）、暂停渲染、DEV 投影辅助
- `client/src/theme.css`：仅 `.globe-stage-layer` / `data-map-revealed` / `.map-engine-boot` 等地图样式
- `client/src/arrival.css`：仅 `:not(.globe-stage-layer)` 修复
- `package.json` / `bun.lock`：仅 `maplibre-gl` 依赖相关行

**C. 明确不要暂存**
- `client/src/ai/*`、`server/src/ai/*`、`client/src/api.ts`、`client/src/components/FeedTabs.tsx`、`server/src/index.ts`、`server/src/geo*`、`client/src/geo/*`、`client/src/globeGeoLayer.ts`（P2 旧地球数据层，若未纳入本次提交）
- 所有 X 模块、AI 精选、P1/P2 的改动与文档、`docs/qa/ai-intel`、`docs/qa/x-*`、`docs/qa/p1-*` 等

### 11.3 建议提交命令（授权后执行）

```powershell
cd D:\polyglobe
git checkout -b feat/dual-engine-map-local
git add client/src/map-engine client/src/assets/geo/ne_10m_admin_0_countries.geojson
git add scripts/qa/e2e-map-engine.mjs scripts/qa/preview-server.mjs scripts/qa/smoke-dist-map.mjs scripts/qa/record-map-demo.mjs
git add docs/qa/map-engine "docs/POLYGLOBE-双引擎地图升级报告.md"
git add -p client/src/App.tsx client/src/Globe.tsx client/src/theme.css client/src/arrival.css package.json bun.lock
git diff --cached --stat          # 人工核对：不得出现 AI/X/P1/P2 文件
git commit -m "feat(map): add Three.js + MapLibre dual-engine map system (local)"
```

### 11.4 回滚方案

```powershell
# 尚未提交时的回滚（保留工作区，仅撤销暂存）
git restore --staged client/src/map-engine client/src/assets/geo scripts/qa/e2e-map-engine.mjs `
  scripts/qa/preview-server.mjs scripts/qa/smoke-dist-map.mjs scripts/qa/record-map-demo.mjs `
  docs/qa/map-engine "docs/POLYGLOBE-双引擎地图升级报告.md"

# 已提交后的回滚（仅本地分支；不要 push）
git switch main
git branch -D feat/dual-engine-map-local
# 如需保留分支但撤销提交：git revert <commit-sha>（不 push）
```

**生产回滚**：本任务未部署，无生产回滚动作；若未来另行授权部署，应使用 Railway 部署版本回滚到上线前 release，并以 `git revert` 回退对应提交，同时确认生产环境 `maplibregl` 字体/瓦片/Esri 授权与缓存均可用。

---

## 12. 明确未做事项

- 未部署 Railway，未触碰生产 `polyglobe.up.railway.app`，未修改生产配置或数据库。
- 未 commit、未 push、未创建 PR。
- 未修改 AI 精选、X Intelligence、新闻后端、数据库结构或既有全球头条逻辑。
- 未把任何未授权瓦片服务包装为生产级无限数据源；Esri 影像的商业/生产授权仍是上线前必须解决的前置条件。