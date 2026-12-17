# POLYGLOBE 3D · 情报图层

交互式 3D 地球新闻站：34 个国家频道（全球综合 + 33 国），每频道当前 Top 10 头条（共 340 条），每小时自动刷新，NEW 新内容标记，中英双语翻译，ISS 实时位置，浅色 / 深色主题与本地记忆。

任何人用普通浏览器打开就能用。

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | React 19 + Vite 7 + Three.js 0.187（3D 地球）+ @tanstack/react-query |
| 后端 | Bun 1.4（`Bun.serve` 单进程）+ drizzle-orm + `bun:sqlite` + node-cron |
| 数据 | Google News RSS（公开，无 key）+ CelesTrak ISS TLE（公开，无 key） |
| 翻译 | 可插拔：默认 MyMemory 免费接口（免 key）；可选 OpenAI 兼容 LLM |

## 快速开始（本地运行）

### 一键启动（Windows，推荐）

把项目文件夹里的 `start.bat` 双击即可：首次自动装依赖、构建前端，之后直接启动，4 秒后自动打开浏览器（http://localhost:3000）。不要关弹出的黑窗口，关掉服务就停了，按 `Ctrl+C` 停止。

- 开机自启：右键 `start.bat` → 发送到 → 桌面快捷方式，再把快捷方式放进按 `Win+R` 输入 `shell:startup` 打开的文件夹。
- 启动前先打开 Clash Verge 等代理软件，服务端启动时会自动识别代理端口。
- 想彻底不用开电脑：部署到服务器（见下方“独立部署”），打开网址就能用，不用本地跑服务。

```bash
# 0. 先打开代理软件（Clash Verge 等）——服务端启动时会自动识别本机代理端口
#    （依次探测 7890、7891、7892、7893、7897、10809、10808、8080、1080、3128、65533），
#    识别到了就走代理拉 Google News RSS；没开代理则回退直连（国内直连会超时、页面显示 0 条）
# 1. 安装依赖（需 Bun 1.3+；无 Bun 可用 Node 20+ + npm，见下方说明）
bun install

# 2. 构建前端
bun run build

# 3. 启动（首次启动库为空时先读内置快照，见下；每小时整点自动刷新）
bun run start
# 打开 http://localhost:3000
# 启动日志里认准这一行：[rss] RSS 代理：127.0.0.1:7890（自动识别）；若没识别到会打印回退直连的提示
```

内置演示快照（2026-12-10 加）：`server/seed-snapshot.json` 随代码提交（34 频道 / 340 条，2026-12-10 17:04 导出）。`data/` 不进仓库，新克隆的机器首次启动库是空的，若当时没开代理、首次拉取全失败，页面会是空地球——现在启动时先把快照写入库，离线也能演示；刷新成功后自然被新数据顶掉。演示前请在一台能拉新闻的机器上重新导出一次再提交：`bun scripts/export-seed.ts`（快照里的 NEW 标记已清零，首次打开不会满屏 NEW）。若快照超过一天没更新，演示时显示的是旧闻，顶栏时间能看出来。

代理说明：服务端启动时自动识别本机代理端口（依次探测 7890、7891、7892、7893、7897、10809、10808、8080、1080、3128、65533，第一个能 CONNECT 通 news.google.com 的即采用）；`RSS_PROXY_URL` 可手动指定一个端口（优先于自动识别），设为空字符串则关闭代理只走直连。Bun 的 fetch 不走 Windows 系统代理、也不认 `HTTPS_PROXY` 环境变量，所以由服务端代码显式建 CONNECT 隧道（`server/src/proxyFetch.ts`）去拉 RSS；代理没开时自动回退直连。隧道失败后下次拉取会重新识别端口（代理软件刚打开/刚换端口时不用重启服务，点一次“立即刷新”即可）。不想走代理代码也可改用 Clash 的 TUN 模式（全局接管本机流量），同样能跑。

开发模式（前端热更新）：

```bash
# 终端 1：后端（代理到 Vite）
bun run dev
# 终端 2：前端
bun run dev:client
# 打开 http://localhost:3000（后端代理 Vite）或 http://localhost:5173
```

环境变量：复制 `.env.example` 为 `.env` 后修改。关键变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 3000 | 服务监听端口 |
| `DATABASE_PATH` | `./data/app.db` | SQLite 文件路径 |
| `REFRESH_INTERVAL` | `0 * * * *` | 新闻刷新 cron（每小时整点） |
| `RSS_PROXY_URL` | 自动识别 | RSS 拉取走的本地 HTTP 代理；不设则自动识别本机端口，设为空字符串则关闭代理只走直连 |
| `TRANSLATION_PROVIDER` | `auto` | `auto` / `mymemory` / `llm` / `none` |
| `TRANSLATION_API_KEY` | — | LLM 翻译 key（设置后 auto 走 LLM） |
| `TRANSLATION_API_BASE` | `https://api.openai.com/v1` | OpenAI 兼容接口地址 |
| `TRANSLATION_MODEL` | `gpt-4o-mini` | 翻译模型名 |
| `TRANSLATION_EMAIL` | — | 填邮箱可把 MyMemory 免费额度提到约 50000 字符/天 |

## 独立部署（Docker）

```bash
# 方式一：docker compose（推荐，数据卷持久化）
docker compose up -d --build
# 打开 http://<服务器IP>:3000

# 方式二：直接 docker run
docker build -t polyglobe-standalone .
docker run -d --name polyglobe -p 3000:3000 \
  -v polyglobe-data:/app/data polyglobe-standalone
```

生产建议：前面加 Nginx/Caddy 反向代理 + HTTPS（域名解析到服务器后，Caddy 可自动签发证书）。`data/` 目录（SQLite）请做好备份。

## 部署到 Render（免费版）

仓库里已有 `render.yaml`（Blueprint）：在 Render 控制台选 New → Blueprint，指向本仓库，按文件创建即可（Docker 构建、免费版、美国 Oregon 区、健康检查 `/api/health`）。免费版 15 分钟无访问会休眠、下次访问约 1 分钟唤醒，且无持久磁盘——重启后启动时自动重新拉取新闻，NEW 标记与翻译缓存会丢失。`DATABASE_PATH` 已在 `render.yaml` 里设为 `/app/data/app.db`，`RSS_PROXY_URL` 留空即直连 Google News。

## 后端接口（5 个 REST 端点，1:1 对应原项目动作）

| 端点 | 说明 |
|---|---|
| `GET /api/globe-data?since=<version>` | 34 频道快照；传上次的 `version` 且无变化时返回 `{"unchanged":true}`（约 55 字节） |
| `POST /api/refresh-news` | 立即拉取全部 34 个 RSS，返回 `{updated, failed, version}` |
| `POST /api/mark-channel-read` | `{"channelId":"cn"}`：清除该频道 NEW 标记（服务端持久化） |
| `POST /api/translate-titles` | `{"items":[{"channelId","url","title","sourceLang"}],"targetLang"}`：批量翻译，带缓存 |
| `GET /api/iss-position` | ISS 实时经纬度 / 高度 / 速度（TLE + SGP4 推算）；TLE 不可达时返回 503 + 原因 |
| `GET /api/health` | 健康检查 |
| `GET /api/article?url=…&title=…&source=…` | 读取原站正文或媒体订阅内容。检查 `contentStatus` 和 `summaryKind` 区分正文和摘要。失败时保留原站原因与 HTTP 状态。 |
| `GET /api/related-article?url=…` | 使用同一篇文章的原文地址查找其他来源。返回 `{related: {basis, source, article}}`，无可读候选时返回 `{related: null}`。 |
| `GET /api/resolve-url?url=…&title=…` | 只解析不抓正文：返回最终 URL、canonical、标题校验结果（诊断用） |

## 站内阅读（2026-12-10 加）

原站拒绝访问时，阅读器会尝试匹配媒体公开订阅中的同一篇文章，核对网址、来源和标题。网页正文标记为 `SUCCESS_FULL`。订阅内容标记为 `SUCCESS_SUMMARY`，其中 `rss-body` 表示通过正文质量检查的订阅内容，其余按摘要展示。

原文失败或仅有摘要时，阅读器会单独请求相关报道。服务器只接受近期有失败记录的已知头条，按站内同题关系、近期已验证的相似报道或 Google News 同组链接查找候选。每次最多尝试三家媒体，同时最多执行两次查找。相关报道有自己的标题、来源、链接和翻译，原文的成功率单独统计。用户仍可打开原文或重试。

原站指定的 `Retry-After` 同样适用于手动重试。通常 401 和 403 会缓存 24 小时。对同站有成功记录的后台 403，用户在一分钟后点开可复查一次。若同一篇文章在过去一天内曾成功读取，随后用户首次遇到 403，则先缓存五分钟。再次被拒绝后恢复常规等待时间。

Google News RSS 给的链接是 `news.google.com/rss/articles/CBMi…` 中转链接，CBMi 令牌本身是加密不透明串、解不出原站地址。2026-12-12 起新增签名解析（`server/src/googleNews.ts`）：抓中转页取 `data-n-a-sg`/`data-n-a-ts` 签名参数，调 Google 内部 batchexecute `Fbv4je` 接口换回真实原文 URL（机制参考 MIT 许可的 [dariandanciu/google-news-url-decoder](https://github.com/dariandanciu/google-news-url-decoder)，独立实现、未引入其依赖，已用线上真实条目验证）。这是未公开接口、可能随 Google 改版失效，失效时明确降级保留原链接。不靠猜、不靠标题模糊搜索认定原文：

- **直连补充源**：`cn` 频道追加央视 JSONP（中国/国际各 5）+ 新华网首页（5）+ 中新网 RSS（中国 5）；`global` 追加央视国际（4）+ 中新网国际（4）+ BBC 国际（4）；`gb` 追加 BBC 头条（5）+ BBC 国际（5）。每频道上限 22 条，每源上限 5 条。这些条目带真实原文 URL，列表里有「可读」标记，点标题直接站内读。Google News 条目刷新时批量签名解析（SQLite 缓存优先、全局并发上限 4、429 指数退避、失败短 TTL 缓存）：解析成功补 `canonicalUrl`/`sourceDomain` 并标可读（原始链接保留在 `googleNewsUrl`），失败保留原链接并写 `urlResolveStatus=failed` + 失败原因，绝不虚标可读。
- **URL 解析**（`server/src/resolveUrl.ts` + `googleNews.ts`）：Google News 链接先签名解析为真实 URL（有真实 URL 后不再请求中转页），再手动跟随重定向（最多 5 跳，每跳校验），只接受 http/https、80/443 端口，拦内网/保留 IP；取 canonical（只认同站）；校验页面标题与新闻标题是否匹配（标准化 + 栏目名前缀容错），不匹配就失败，绝不张冠李戴。
- **正文提取**（`server/src/article.ts`，接口不变）：Readability（@mozilla/readability + linkedom）和正则提取器都跑，取正文总字数多的那个——央视正文写在 script 字符串里时只有正则能提到；都太短时走短讯兜底（#detail 等区域最长文本块 ≥60 字）；图片取内容图 + og:image（logo/广告图已过滤），发布时间取 article:published_time 等。失败分码：`google-news` / `invalid-url` / `http-error` / `timeout` / `blocked` / `title-mismatch` / `no-content` / `js-required` / `paywall`，前端如实显示原因，不伪造正文。
- **缓存**：正文内存缓存 1 小时 / 100 条；Google News 解析结果存 `url_resolutions` 表（`drizzle/0010`，成功 7 天、失败 1 小时、429 失败 15 分钟）；正文解析记录同表另行区分。
- **已知不行**：路透社直连被 401 拦且 robots.txt 明确禁止自动抓取，只能走 Google News 发现（读不了）；人民网官方 RSS 已停更（最后一条 2025-06-05），改走首页且链接更新慢（测试时约 20 天前）；新华网官方 RSS 子域名已死，改走首页；Google News 链接经签名解析后可读性取决于原站：2026-12-12 实测抽样 40 条未解析条目，URL 解析成功率 40/40，正文可读率 25/40（失败为原站拦截/付费墙/页面超 2MB 上限/标题不一致，均如实降级并保留打开原文入口）。

## 频道清单（34 个，可改）

定义在 `server/src/channels.ts`，id / 名称 / 经纬度取自原项目实时数据：

| id | 频道 | 源类型 |
|---|---|---|
| `global` | 全球综合 | Google News 头条（en-US） |
| `cn` `jp` `kr` `us` `gb` `fr` `de` `es` `it` `pl` `ua` `ru` `in` `pk` `th` `vn` `id` `au` `nz` `tr` `sa` `eg` `ng` `za` `ke` `ca` `mx` `br` `ar` `cl` | 中国、日本、韩国、美国、英国、法国、德国、西班牙、意大利、波兰、乌克兰、俄罗斯、印度、巴基斯坦、泰国、越南、印度尼西亚、澳大利亚、新西兰、土耳其、沙特阿拉伯、埃及、尼日利亚、南非、肯尼亚、加拿大、墨西哥、巴西、阿根廷、智利 | 各国 Google News 本地版 RSS |
| `mn` `kz` `ir` | 蒙古、哈萨克斯坦、伊朗 | 关键词搜索源（无本地版）；蒙古过滤标题含 `inner mongolia` 的条目 |

改频道：编辑 `server/src/channels.ts` 里的 `CHANNELS`（id、名称、经纬度、feed 地址），重启即生效。

## 数据库结构（SQLite + drizzle，`drizzle/0001–0006`）

| 表 | 内容 |
|---|---|
| `channel_snapshots` | `channel_id` 主键、`fetched_at`、`items_json`（Top 10 JSON）、`has_new`（0/1）、`new_urls_json`（未读新内容归一化 URL 数组 JSON）——34 行 |
| `tle_cache` | `id`=1、`line1`、`line2`、`fetched_at`——ISS 两行轨道根数缓存 |
| `translations` | `(item_key, lang)` 复合主键、`translated_text`、`created_at`——翻译缓存，随快照剪枝 |
| `url_resolutions` | `url_key` 主键、`canonical_url`、`source`、`status`、`failure_code`、`resolved_at`——URL 解析结果记录（0006） |
| `__drizzle_migrations` | 已应用迁移记录（5 条） |

用户记忆分两层：服务端 SQLite（上表）+ 浏览器 localStorage，键名与原项目一致：`pg-theme`（主题）、`pg-prefs`（图层/旋转/播报/翻译语言/侧栏）、`pg-search-history`（最多 12 条）、`pg-scroll`（浏览与滚动位置）。页面左栏底部有「清除记忆并恢复默认设置」（主题除外）。

## 功能与交互（与原项目一致）

- 3D 地球：拖动旋转、滚轮缩放、双指捏合缩放；俯仰角限制 ±66°；33 个国家名标签；ISS 实时标记；内嵌陆地掩码（world-atlas land-110m 光栅化，`client/src/landMask.ts`），大陆可见、太平洋一侧不再是空白球面；窄屏自动拉远相机保证圆盘放得下（最远 12）。
- 点地球上的国家（标记或标签，屏幕空间点选、36px 容差、背面不可点）：选中 + 转到居中 + 直接打开该国头条详情卡（打开即清除该频道 NEW 标记）；拖动不弹详情卡；点空白球面回到全球综合总览。
- 自动旋转：1× 约 0.03 rad/s（肉眼可见的慢速）。拖动时停、详情卡打开时停；聚焦到具体国家或关闭详情卡后保持 20 秒不动（不要刚转过去就把国家转走），无操作满 20 秒后恢复；回到全球综合总览不设保持，空闲 3 秒即恢复。根因记录：之前不动是因为 `THREE.Timer.getDelta()` 在不调 `update()` 时恒为 0（从 `THREE.Clock` 换过来时漏了 `update()` 调用），已修。
- 点播报芯片：只选中并转过去；点「查看 XX 头条」才开详情卡；点全球头条流条目：定位到该新闻所属国家并直接打开详情卡。
- 国家标签去拥挤：每帧按朝向淡出（背面藏起）、球边 70px 内渐淡到消失、屏幕碰撞的重叠标签变淡（选中除外）；“全球综合”不在球面上画标签（其位置正落在欧亚密集区）；ISS 标签同样按朝向淡出并抬高，减少与日本/印尼标签的重叠。
- 详情卡：点空白处 / ✕ / Esc 关闭；自动播报轮换不会重新打开它；手机端变为底部弹窗。
- 播报区：每 9 秒轮换一个国家；NEW 标记规则：刷新时对比归一化链接产生，逐条记录未读新内容（详情卡里每条新头条旁有红色“新”标记，频道列表和播报区多条时显示 `NEW ×n`）；未读标记是粘性的——没读过的情况下再刷新也不会消失，只有阅读后才清除，自动轮播不清除。同一篇文章换个跳转链接不算新（链接归一化 + 标题去重）。
- 翻译下拉只支持中文和英语：zh-Hans、en（2026-12-11 收窄，原 17 种里的其余 15 种已下线，接口返回 400）。
- 玻璃拟态克制使用：只用于顶层面板（顶栏/侧栏/播报区/详情卡），文字密集区用实底；深色/浅色切换；视觉焦点：地球舞台 → 播报区 → 左右栏。

## 已知限制（诚实说明）

- **翻译默认走 MyMemory 免费接口**：匿名额度约 5000 字符/天/IP；本机实测时该 IP 的当日额度已用完，端点会诚实返回原文 + 提示（`ok:false`，不写缓存）。日常使用或部署到自己的服务器后额度会恢复；重度使用请配置 `TRANSLATION_API_KEY` 走 LLM。
- **翻译不支持的语言**：只支持中文（zh-Hans）和英语（en）；印地语（hi）、波斯语（fa）、乌尔都语（ur）、蒙古语（mn）及原 17 种里的其余 15 种（ja、ko、es、fr、de、it、pt、ru、ar、tr、th、vi、id、pl、uk）均不支持，接口返回 400 + 原因；中文只接受 `zh-Hans`，`zh` / `zh-CN` 会被拒绝（与原项目现状一致）。
- **ISS 位置依赖 CelesTrak 出网**：本机实测 `celestrak.org` 不可达（TLE 与 JSON 格式均超时），`GET /api/iss-position` 返回 503 + 原因，前端显示「位置暂不可用」，不编造位置。部署到能正常访问 `celestrak.org` 的服务器后即可恢复（TLE 缓存 6 小时）。
- **蒙古/哈萨克斯坦/巴基斯坦搜索源**：可能混入几天前的旧闻（原项目已知问题，本实现未改——频道定义时已说明）。
- **Docker 镜像构建未在本机验证**：本机 Docker daemon 可启动，但 `registry-1.docker.io` TLS 握手超时，拉不到 `oven/bun` 基础镜像（本机网络限制，非 Dockerfile 问题）。Dockerfile 为标准多阶段 Bun 构建，构建上下文仅 163KB；在能正常访问 Docker Hub 的服务器上应可直接构建。
- **双指捏合缩放**：已实现（与滚轮同范围 3.4–12），但未在真机上验证。
- 欧洲国家标签在密集视角下仍可能只显示其中几个（去拥挤逻辑会把重叠的变淡，选中/朝向最正的优先显示），可通过图层开关隐藏标签。

## 实测记录（2026-12-04，本机 Bun 1.4.4 / Node 24）

- `bun install`：83 个包，成功。
- 前端构建：`bun run build` 成功（824KB JS，含 Three.js；Vite 有 chunk > 500KB 提示，仅警告）。
- 类型检查：`tsc --noEmit` 前端与服务端均通过。
- 启动：`PORT=3100 bun server/src/index.ts`，首次启动自动拉取：`updated=34 failed=none`。
- `GET /api/globe-data`：200，34 频道 / 340 条，无空频道；`?since=<version>` 返回 `{"unchanged":true}`，仅 55 字节。
- `POST /api/refresh-news`：200，`updated=34 failed=[]`（多次复测一致）。
- `has_new` 语义：人工从库中删 1 条 cn 新闻 → 刷新后 `cn.hasNew=true` → `POST /api/mark-channel-read` → `cn.hasNew=false`。验证通过。
- `POST /api/translate-titles`（zh-Hans）：200，`provider=mymemory`，因本机 IP 额度用完返回原文 + 提示，`ok:false`（未写缓存）；不支持的 `hi` 返回 400 + 支持列表。翻译成功路径未在本机验证（额度原因）。
- `GET /api/iss-position`：本机 celestrak 不可达，返回 503 + 原因（30 秒后返回，因两次 15 秒拉取超时；已修 `Bun.serve` 默认 10 秒掐断请求的坑，`idleTimeout` 设为 120）。
- 静态页：`GET /` 200；Chrome 158 无头渲染：React 挂载成功，34 个频道行、10 条全球流、5 条播报、canvas 地球均已渲染，控制台 0 错误（修掉 THREE.Clock 弃用警告后无任何 console 输出）；桌面 1440×900 与手机 390×844 截图验证通过。
- 修复记录：`Bun.serve` 默认 `idleTimeout=10s` 会掐断慢请求（已设 120）；RSS 标题去掉了 ` - 来源` 后缀（与原项目一致）；国家标签初始尺寸过大已缩小并改为背面遮挡。

## 项目结构

```
polyglobe-standalone/
├── package.json            # Bun + React + Vite + Three.js + drizzle
├── .env.example            # 环境变量说明
├── Dockerfile              # 多阶段构建（oven/bun）
├── docker-compose.yml      # 一键部署（数据卷持久化）
├── drizzle/                # 0001–0004 迁移 + journal
├── server/src/
│   ├── index.ts            # Bun.serve 入口：5 个 REST 端点 + 静态托管 + cron
│   ├── db.ts               # drizzle + bun:sqlite + 迁移执行器
│   ├── schema.ts           # 三张表
│   ├── channels.ts         # 34 个频道定义
│   ├── rss.ts              # Google News RSS 拉取/解析（http(s) 白名单）
│   ├── tle.ts              # CelesTrak TLE + satellite.js SGP4
│   ├── translate.ts        # 翻译提供方抽象（MyMemory / LLM / none）
│   └── news.ts             # 刷新、has_new、增量 version、翻译剪枝
└── client/
    ├── index.html
    ├── vite.config.ts
    └── src/
        ├── main.tsx        # QueryClient
        ├── App.tsx         # 布局/播报/详情卡/翻译/记忆
        ├── Globe.tsx       # Three.js 地球（拖动/缩放/捏合/标签/弧线/ISS）
        ├── api.ts          # 5 个端点封装
        └── theme.css       # 玻璃拟态 + 深/浅色 + 响应式
```

## License

© 2026 1627482837z-creator · MIT License，见 [LICENSE](LICENSE)。
