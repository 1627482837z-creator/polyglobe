import { launchBrowser, openPage, sleep } from "./browser.mjs";

const base = process.env.POLYGLOBE_BASE_URL || "http://localhost:5173/";
const browser = await launchBrowser();
const { context, page, logs } = await openPage(browser, base, { width: 1440, height: 900, dpr: 1 });
try {
  await page.waitForFunction(() => !!window.__POLYGLOBE_MAP__ && !!window.__POLYGLOBE_GLOBE__, null, { timeout: 45000 });
  await page.waitForFunction(() => "arrived" in document.documentElement.dataset, null, { timeout: 30000 });
  await sleep(500);
  console.log("initial", JSON.stringify(await page.evaluate(() => window.__POLYGLOBE_MAP__.getState()), null, 2));
  await page.screenshot({ path: "docs/qa/p1-global-before-map.png" });
  await page.evaluate(() => window.__POLYGLOBE_MAP__.enterCountry("EGY"));
  await sleep(500);
  await page.screenshot({ path: "docs/qa/map-smoke-entering.png" });
  await page.waitForFunction(() => window.__POLYGLOBE_MAP__.getState().machine.state === "MAP_ACTIVE", null, { timeout: 20000 });
  await sleep(2500);
  console.log("active", JSON.stringify(await page.evaluate(() => window.__POLYGLOBE_MAP__.getState()), null, 2));
  await page.screenshot({ path: "docs/qa/map-smoke-egypt.png" });
  console.log("logs", logs.slice(-15).join("\n"));
} catch (e) {
  console.error("ERR", e);
  console.log("logs", logs.slice(-25).join("\n"));
} finally {
  await context.close();
  await browser.close();
}