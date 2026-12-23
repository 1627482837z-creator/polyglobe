// B2 UI 冒烟：打开已构建前端 → 点击右栏「AI 精选」页签 → 截图 + 汇总可见文本与控制台错误
// 用法：bun scripts/qa/shot-ai.mjs "<url>" "<out.png>"
import fs from "node:fs";
import path from "node:path";
import { launchBrowser, openPage, sleep } from "./browser.mjs";

const [url, out = "docs/qa/b2-ai-tab.png"] = process.argv.slice(2);
const browser = await launchBrowser();
const { page, logs } = await openPage(browser, url, { width: 1440, height: 900 });
await sleep(5000);

const tab = page.locator("#ai-tab");
const hasTab = await tab.count();
if (hasTab) {
  await tab.click();
  await sleep(4000);
}
const info = await page.evaluate(() => {
  const panel = document.querySelector("#ai-panel");
  const cards = Array.from(document.querySelectorAll("#ai-panel .ai-card")).map((el) => ({
    title: el.querySelector(".ai-card-title")?.textContent?.slice(0, 60),
    score: el.querySelector(".ai-score")?.textContent,
    hasLink: !!el.querySelector("a.ai-card-link"),
    linkTarget: el.querySelector("a.ai-card-link")?.getAttribute("target"),
  }));
  return {
    tabs: Array.from(document.querySelectorAll(".feed-tabs [role=tab]")).map((b) => ({
      id: b.id,
      selected: b.getAttribute("aria-selected"),
      text: b.textContent?.replace(/\s+/g, " ").trim(),
    })),
    panelHidden: panel?.hasAttribute("hidden") ?? null,
    unavailable: document.querySelector("#ai-panel .ai-unavailable")?.textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? null,
    status: document.querySelector("#ai-panel .ai-panel-status")?.textContent?.replace(/\s+/g, " ").trim().slice(0, 160) ?? null,
    cardCount: cards.length,
    cards: cards.slice(0, 4),
    disclaimer: document.querySelector("#ai-panel .ai-panel-disclaimer")?.textContent?.slice(0, 80) ?? null,
  };
});
fs.mkdirSync(path.dirname(out), { recursive: true });
await page.screenshot({ path: out });
console.log(JSON.stringify({ url, out, info, logs: logs.filter((l) => !/favicon|WebGL|GPU|deprecated/i.test(l)).slice(0, 12) }, null, 2));
await browser.close();