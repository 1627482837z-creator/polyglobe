import { chromium } from "playwright-core";

export const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

export async function launchBrowser(extraArgs = []) {
  return chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      "--ignore-gpu-blocklist",
      "--enable-gpu",
      "--use-angle=d3d11",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      ...extraArgs,
    ],
  });
}

export async function openPage(browser, url, { width = 1440, height = 900, dpr = 1 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const logs = [];
  page.on("console", (m) => { if (["error", "warning"].includes(m.type())) logs.push(`[${m.type()}] ${m.text()}`); });
  page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
  page.on("requestfailed", (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  return { context, page, logs };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));