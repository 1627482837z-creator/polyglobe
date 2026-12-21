# POLYGLOBE · A Living Digital Earth

**面向全球信息可视化的交互式 3D 数字地球与新闻平台。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](package.json)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](package.json)
[![Three.js](https://img.shields.io/badge/Three.js-WebGL-000000?logo=threedotjs)](package.json)
[![Bun](https://img.shields.io/badge/Bun-runtime-F9F1E1?logo=bun&logoColor=111111)](package.json)

**[在线体验](https://polyglobe.up.railway.app/)** · [快速开始](#快速开始) · [技术架构](#技术架构) · [部署](#部署) · [已知限制](#已知限制)

POLYGLOBE 将交互式地球、来自不同国家和媒体的新闻，以及可追溯的原文阅读放在同一个界面中。它不仅帮助读者发现报道，还明确区分已核验的正文、待核验内容与原文入口，避免把摘要或无法确认的内容标记为全文。

## 核心功能

- **全球新闻浏览**：1 个全球综合频道和 33 个国家频道；支持关键词搜索、按时间及来源筛选。新闻条数随快照变化，而非固定为 340 条。
- **来源可追溯的阅读器**：分层展示全文、未验证内容、摘要与原文入口；保留媒体、发布时间及正文抓取状态。
- **中英翻译**：按需翻译可见标题和正在阅读的正文，保留原文；翻译不可用时回退原语内容。
- **同题报道与热点发现**：通过标题词项、相似度及时间窗口对来自不同媒体的报道进行归组，保留原始来源。
- **动态数字地球**：支持旋转、缩放、频道定位；使用 NASA 地表纹理、昼夜光照、历史云图、夜灯与大气效果。
- **深空观景**：提供地球、月球与太阳之间的镜头切换，以及时间与视角控制。
- **阅读体验**：桌面与移动端响应式界面、大字阅读、阅读位置及偏好记忆；阅读期间暂缓列表换版。

## 技术架构

```mermaid
flowchart TD
    A[RSS / 媒体站点] --> B[采集与 URL 解析]
    B --> C[正文提取与来源、完整性核验]
    C --> D[(SQLite + Drizzle ORM)]
    D --> E[Bun HTTP API / 快照版本通知 SSE]
    E --> F[React / TanStack Query]
    F --> G[频道、筛选与阅读器]
    F --> H[Three.js / WebGL 数字地球]
    H --> I[NASA 影像 / 天文计算]
    F --> J[按需翻译]
    J --> E
```

| 层级 | 技术与职责 |
| --- | --- |
| 编程语言 | TypeScript：前后端共享数据模型与类型 |
| Web 前端 | React 19、Vite 7、TanStack Query：交互、构建和请求缓存 |
| 3D 图形 | Three.js 0.187、WebGL、自定义 GLSL 着色器：地球、天体与光照 |
| 后端 | Bun（`Bun.serve`）：HTTP 接口、静态资源、刷新与核验任务调度 |
| 存储 | SQLite（`bun:sqlite`）、Drizzle ORM、原生 SQL：快照、正文、状态、翻译等数据 |
| 内容提取 | RSS、Mozilla Readability、LinkeDOM、媒体规则、结构化数据与 HTML 清洗 |
| 信息处理 | URL 规范化、来源及正文核验、Jaccard 相似度、可插拔翻译 |
| 实时更新 | Server-Sent Events (SSE)：通知前端新闻版本变化 |
| 部署 | Docker / Docker Compose；在线服务运行于 Railway |

依赖版本以 [`package.json`](package.json) 与锁文件为准。

### 正文真实性与可读性

1. 从 RSS 与直接来源取得候选文章，规范化地址并去重。
2. 解析真实媒体地址，检查跳转、域名和标题匹配情况。
3. 使用媒体专用规则、Readability、DOM 与结构化数据等路径提取正文。
4. 对正文完整性、无关内容、来源及访问限制进行质量判断。无法确认的内容按实际状态呈现。
5. 后台核验队列、缓存及重试机制逐步补充可读文章；快照记录公开可访问的条目。

“已验证全文”表示系统对提取内容与来源及完整性进行了技术检查，并不意味着报道中的所有事实已经独立核实。项目不把绕过付费墙或突破来源访问限制作为获取全文的方式。

### 三维地球与数据来源

- 三维定位：将频道参考经纬度转换为球面坐标；频道标记不是新闻事件的精确事发地。
- 昼夜模型：根据 UTC 估算太阳方向，以地表法线与光照方向的关系混合日照和夜侧画面。
- 分层渲染：地表、海面、云层、大气及夜灯分别渲染；云图和夜灯为历史影像，不是实时天气或停电监测。
- 极光：可参考有效 NOAA 预报；无有效预报时使用明确标注的模拟效果。

## 快速开始

需要 Bun 和支持 WebGL 的现代浏览器。

```bash
git clone https://github.com/1627482837z-creator/polyglobe.git
cd polyglobe
bun install
bun run build
bun run start
```

访问 <http://localhost:3000>。Windows 用户也可以双击 `start.bat`，按 `Ctrl+C` 停止服务。首次启动可读取内置演示快照，避免无新闻时页面为空；请结合页面更新时间判断数据新鲜度。

开发模式分别在两个终端运行：

```bash
bun run dev
```

```bash
bun run dev:client
```

后端开发入口默认为 `http://localhost:3000`，Vite 默认为 `http://localhost:5173`。

如果需要为离线演示更新内置快照，可在能正常获取新闻的环境运行 `bun scripts/export-seed.ts`，并核对生成内容与时间。

运行现有服务端测试：

```bash
bun run test
```

### 环境变量

将 [`.env.example`](.env.example) 复制为 `.env`，根据本机或部署环境填写。不要提交实际 API 密钥。

| 变量 | 用途 |
| --- | --- |
| `PORT` | 服务监听端口（本地默认 3000） |
| `DATABASE_PATH` | SQLite 路径（本地默认 `./data/app.db`） |
| `RSS_PROXY_URL` | 可选新闻源代理；不设时可自动识别本地代理，空字符串表示直连 |
| `TRANSLATION_PROVIDER` | 翻译渠道选择；默认 `auto` |
| `TRANSLATION_API_KEY` | 可选 OpenAI 兼容翻译接口密钥 |
| `TRANSLATION_API_BASE` / `TRANSLATION_MODEL` | 可选 LLM API 地址及模型 |
| `TRANSLATION_EMAIL` | 可选 MyMemory 联系邮箱 |
| `TRANSLATION_AZURE_KEY` / `TRANSLATION_AZURE_REGION` | 可选 Azure 翻译配置 |

翻译渠道、限制和额外开关以当前 `.env.example` 及 `server/src/translate.ts` 为准；配置了某个渠道不代表该渠道一定可用。

## 部署

### Docker Compose

```bash
docker compose up -d --build
```

默认访问 `http://localhost:3000`。Compose 配置使用数据卷保存 SQLite；自托管可通过 HTTPS 反向代理提供服务，并定期备份数据库。

也支持直接构建 Docker 镜像：

```bash
docker build -t polyglobe .
docker run -d --name polyglobe -p 3000:3000 \
  -v polyglobe-data:/app/data polyglobe
```

### Railway

- 仓库提供多阶段 [`Dockerfile`](Dockerfile)，构建前端后由 Bun 服务同一端口提供 Web 与 API。
- 在部署环境中配置 `PORT`、所需环境变量，并将持久化卷挂载至 `/app/data`（`DATABASE_PATH=/app/data/app.db`）。
- 健康检查路径：`/api/health`。不要将密钥写入仓库。
- 线上部署配置独立于代码；更新文档本身不代表软件版本已发布。

已有 [`render.yaml`](render.yaml) 可供 Render 自托管部署参考；是否可用取决于服务套餐、出网能力和当前配置，注意持久化存储。

## 核心接口

| 接口 | 说明 |
| --- | --- |
| `GET /api/globe-data?since=<version>` | 获取新闻快照或查询是否发生变化 |
| `GET /api/publication-events` | SSE 版本通知 |
| `GET /api/health` | 健康检查 |
| `POST /api/refresh-news` | 请求异步刷新新闻 |
| `POST /api/mark-channel-read` | 标记频道已读 |
| `GET /api/article` | 获取公开范围内的文章阅读内容 |
| `POST /api/translate-titles` | 按需批量翻译标题 |
| `POST /api/translate-article` | 按需翻译当前文章 |
| `GET /api/iss-position` | 基于 TLE 轨道数据估算国际空间站位置 |

实际参数和受限的诊断接口以 [`server/src/index.ts`](server/src/index.ts) 为准。

## 项目结构

```text
polyglobe/
├── client/           # React、三维地球、阅读器及交互
│   └── src/
│       ├── App.tsx   # 新闻界面、频道、搜索及阅读器
│       ├── Globe.tsx # 三维地球及图层
│       ├── solar.ts  # 太阳方向计算
│       └── usePublished.ts # 快照版本更新
├── server/src/       # Bun API、采集、核验、翻译及数据库
│   ├── index.ts
│   ├── news.ts
│   ├── article.ts
│   ├── publicationGate.ts
│   ├── verifyQueue.ts
│   ├── events.ts
│   ├── translate.ts
│   └── db.ts
├── drizzle/          # SQLite 迁移
├── scripts/          # 工程脚本
├── tests/            # 测试资源
├── docs/             # 补充技术文档
├── Dockerfile
└── docker-compose.yml
```

## 已知限制

- 新闻数量、发布时间与全文覆盖率受媒体源、网络、访问限制及后台处理进度影响。页面即时全文率不能代表长期覆盖率。
- 提取和翻译可能出现截断、排版丢失或语义偏差。重要报道应结合原文核对；有疑问时保留原始来源。
- 同题聚类属于标题相似度推断，不能保证覆盖所有相关报道或确认新闻事实。
- 3D 渲染依赖设备的 WebGL / GPU 能力。移动端真机表现、网络加载与设备兼容性仍需继续测试。
- 当前公开阅读不要求统一用户登录；接口有文章发布状态、来源与网络地址等范围检查，不能作为任意 URL 代理。

## 数据与素材致谢

- [NASA Blue Marble Next Generation](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-topography-bathymetry/)：地表影像，Reto Stöckli / NASA Earth Observatory。
- [NASA Black Marble 2016](https://science.nasa.gov/svs/black-marble-2016/)：历史夜间灯光影像。
- [NASA Blue Marble 2002](https://science.nasa.gov/earth/earth-observatory/the-blue-marble-true-color-global-imagery-at-1km-resolution/)：历史云层影像。
- [NASA CGI Moon Kit](https://science.nasa.gov/svs/cgi-moon-kit/)：月球纹理与高程数据。
- [NOAA SWPC](https://www.swpc.noaa.gov/products/aurora-30-minute-forecast)：极光预报。
- [HYG Star Database](https://www.astronexus.com/projects/hyg)：星表（CC BY-SA 4.0）。
- [CelesTrak](https://celestrak.org/)：轨道数据；使用 SGP4 算法估算 ISS 位置。

各媒体的报道与第三方素材适用各自的权利与使用条款。项目开源许可证不改变其原有授权。

## 历史记录

[此前的技术说明和历史测试记录](https://github.com/1627482837z-creator/polyglobe/blob/1c023136c4f075d9c25aa037dc499a3812ae3b77/README.md) 可用于追溯实现演进；早期实测结果不代表当前部署的长期表现。

## License

项目代码采用 [MIT License](LICENSE)。
