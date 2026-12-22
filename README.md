# POLYGLOBE 3D · 情报图层

交互式 3D 地球新闻站：34 个频道（全球综合 + 33 个国家），服务端聚合公开新闻源，站内阅读原文正文，中英双语翻译，ISS 实时位置，深空日月与昼夜光影。

线上地址：https://polyglobe.up.railway.app（Railway 部署，普通浏览器打开即用）

立项于 2026-12-04，持续迭代中。方向、功能取舍与每批验收由作者主导，代码为 AI 辅助生成、逐批测试部署上线。

## 它解决什么问题

新闻聚合站常见两个毛病：点开只有摘要或跳走原站，以及抓不到时假装抓到了。POLYGLOBE 的做法是把可读性做成显式状态、诚实标注：

- **可读性五状态**：已验证全文 / 仅摘要 / 已验证失败 / 待验证 / 无法解析。待验证条目点开实时抓取，成功即升级为已验证全文，失败如实显示原因并保留打开原文入口。摘要永远不冒充全文。
- **后台验证队列**：低并发（并发 2、每域名 1、20 秒间隔、150/小时、1500/天）提前核验条目正文，频道公平调度；预算与已验证产出分开记账，不放宽标准追覆盖率。
- **不绕墙**：401/403/robots/付费墙一律不绕。付费墙源走摘要降级并标注（如纽约时报），全挡的源整源拉黑换源（如 USA Today 换卫报美国版、Politico 换 Roll Call、路透社拉黑）。

## 功能一览

- **34 频道聚合**：Google News RSS 发现 + 直连源补充（央视、新华、中新、BBC、卫报美国版、Roll Call 等）；国家频道每频道上限 10 条，全球/中国频道另有配额；蒙古频道英文源、标注「来源供给受限」。
- **站内阅读**：Google News 中转链接签名解析为真实原文 URL（机制参考 MIT 的 google-news-url-decoder，独立实现）；正文提取双引擎（Readability + 正则）取优，图片/发布时间提取，失败分码如实展示；阅读钉住，刷新不打断正在读的文章。
- **翻译链**：LLM（可选）> Google 免费接口 > MyMemory > 火山引擎（月 200 万字符免费，180 万硬停）> 阿里云机器翻译（月 100 万免费，90 万硬停）> Azure（代码就绪未启用）> 原文。逐项质量校验，失败逐项可见、回退原文，不写毒缓存。只支持中文（zh-Hans）与英语（en）。
- **刷新策略**：无周期自动刷新；首次进入且快照超过 30 分钟时后台刷新，手动刷新保留（30 分钟内提示已是最新，真实刷新后 5 分钟冷却）。连续两轮全频道零成功才冻结最后完整快照并明示，冻结期验证队列暂停。
- **3D 地球与深空**：Three.js 地球（昼夜光影、云层、大气、城市夜灯、极光模拟并标注模拟）、太阳月亮、星空；点国家聚焦打开头条，标签去拥挤，ISS 实时标记（CelesTrak TLE + SGP4）。
- **其他**：文章搜索、相关报道、NEW 未读标记、浅色/深色主题、本地记忆（主题/图层/滚动位置）。

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | React 19 + Vite 7 + Three.js + @tanstack/react-query |
| 后端 | Bun（`Bun.serve` 单进程）+ drizzle-orm + `bun:sqlite` |
| 数据 | Google News RSS + 各媒体公开 RSS/直连源 + CelesTrak ISS TLE（均公开、无 key） |
| 翻译 | Google gtx / MyMemory / 火山引擎 / 阿里云 / Azure（可选）/ OpenAI 兼容 LLM（可选） |
| 部署 | Docker + Railway |

测试：646 个（2026-12-21 线上构建 `1c02313` 口径），`bun test` 运行。

## 本地运行

本地拉新闻需要能访问公开新闻源的网络：国内本地开发先打开 Clash 等代理软件，服务端启动时自动识别本机代理端口（也可手动设 `RSS_PROXY_URL`，设为空字符串则直连）。线上部署在海外服务器，直连公开源，不需要代理。

```bash
bun install
bun run build
bun run start
# 打开 http://localhost:3000
```

Windows 可双击项目根目录 `start.bat` 一键启动。首次启动库为空时先读内置演示快照，离线也能打开；刷新成功后被新数据顶掉。

开发模式：

```bash
bun run dev        # 终端 1：后端
bun run dev:client # 终端 2：前端热更新
```

## 部署

```bash
docker compose up -d --build
# 或
docker build -t polyglobe-standalone .
docker run -d --name polyglobe -p 3000:3000 -v polyglobe-data:/app/data polyglobe-standalone
```

`data/`（SQLite）请持久化并备份。仓库含 `render.yaml`（Render Blueprint，免费版会休眠、无持久磁盘）。

关键环境变量（复制 `.env.example` 为 `.env`）：

| 变量 | 说明 |
|---|---|
| `PORT` / `DATABASE_PATH` | 监听端口 / SQLite 路径 |
| `RSS_PROXY_URL` | 本地开发拉 RSS 的代理；不设自动识别，空字符串直连。线上部署不要填 |
| `TRANSLATION_PROVIDER` | `auto`（默认）/ `google` / `mymemory` / `azure` / `llm` / `none` |
| `TRANSLATION_VOLC_ACCESS_KEY_ID` / `TRANSLATION_VOLC_SECRET_ACCESS_KEY` | 火山引擎翻译兜底（可选） |
| `TRANSLATION_ALIYUN_ACCESS_KEY_ID` / `TRANSLATION_ALIYUN_ACCESS_KEY_SECRET` | 阿里云机器翻译兜底（可选） |
| `TRANSLATION_API_KEY` / `TRANSLATION_API_BASE` / `TRANSLATION_MODEL` | OpenAI 兼容 LLM 翻译（可选） |
| `TRANSLATION_AZURE_KEY` / `TRANSLATION_AZURE_REGION` | Azure 翻译（可选） |
| `TRANSLATION_EMAIL` | 填邮箱可提高 MyMemory 免费额度 |

密钥只放部署平台环境变量，不要提交进仓库。

## 主要接口

| 端点 | 说明 |
|---|---|
| `GET /api/globe-data?since=<version>` | 34 频道快照；无变化返回 `{"unchanged":true}` |
| `POST /api/refresh-news` | 立即拉取全部频道 |
| `GET /api/article?url=…` | 站内阅读：正文/摘要状态与失败原因如实返回 |
| `POST /api/translate-titles` | 批量标题翻译，带缓存 |
| `GET /api/iss-position` | ISS 实时位置；TLE 不可达返回 503 + 原因 |
| `GET /api/health` | 健康检查（含构建号、冻结状态） |

## 已知限制（诚实说明）

- 写接口暂无统一登录鉴权与限流，公开部署时需在反向代理层补上。
- 后台提前验证覆盖率受免费抓取预算限制（2026-12-21 七天观察约 23.8%），待验证条目靠点开实时抓取补齐；点开可读率与已验证全文率是两个口径，不混报。
- 免费翻译源有额度上限，链路已做多级兜底与月度硬停，极端流量下会回退原文并明示。
- 蒙古等供给受限频道可能混入数天前旧闻，界面已标注供给受限。
- 极光、云层为模拟/静态图层，界面已标注，不代表实时观测。

## License

© 2026 1627482837z-creator · MIT License，见 [LICENSE](LICENSE)。
