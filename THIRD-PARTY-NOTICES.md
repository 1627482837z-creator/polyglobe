# THIRD-PARTY NOTICES / 第三方开源声明

POLYGLOBE 在 AI 精选层（`server/src/ai/`、`drizzle/0022_ai_intel.sql` 及后续 B2–B4 的提示词/聚簇实现）中，
在结构与算法思路上借鉴了开源项目 **AIHOT**（https://github.com/KKKKhazix/AIHOT ，参考 commit `8008265`）：

- `industry/prompts/` 的提示词结构（预筛三值、五轴评分、防幻觉、自包含标题、answer-first 摘要、事件关系判定）；
- `industry/selection.ts` 的信源分级与入选门槛思路；
- `docs/grouping.md` 与 `packages/backend/src/events/hot.ts` 的事件聚簇与热度算法（独立来源计数、24h 半衰期时间衰减）；
- `packages/backend/src/providers/receipts.ts`、`providers/circuit.ts`、`lib/circuit.ts`、`providers/llm.ts` 与迁移
  `0022_receipt_attempts_budgets.sql` 的预算回执与熔断做法。

上述借鉴均按 POLYGLOBE 的全球新闻口径与 SQLite/Bun 技术栈重写，不构成原项目的复制发布。
**未使用 AIHOT 的名称与 Logo**，POLYGLOBE 界面与品牌标识与 AIHOT 无关。

依据 MIT 许可证要求，附原项目许可证全文如下：

```
MIT License

Copyright (c) 2026 数字生命卡兹克

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 其他数据来源

- 国家/一级行政区/城市边界数据：Natural Earth（Public Domain）。
- 局部高清影像：NASA Blue Marble / GIBS（NASA 公共领域），界面标注「影像：NASA Blue Marble (GIBS)」。
- AI 模型服务：智谱 GLM（`glm-4.7-flash`），调用结果按原服务条款使用。