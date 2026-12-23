/**
 * 代理隧道 TLS 握手失败回退直连（2026-12-23 The Hindu 修复）。
 *
 * 截图现场：本机代理 CONNECT 成功（200），但隧道上到 www.thehindu.com 的
 * TLS 握手被中止（"The operation was aborted"），旧代码抛普通 Error，代理
 * 分支 catch 不认、直接失败，不尝试直连。修复后抛 ProxyTlsError，resolve
 * 层清代理不判死、回退直连再试一次。本文件用本机真实 TCP 假代理复现：
 * 收到 CONNECT 回 200，随后收到 TLS ClientHello 立刻掐断连接。
 */
import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { resolveArticleUrl } from "./resolveUrl";
import { invalidateProxyCache } from "./proxyFetch";

describe("代理隧道 TLS 握手失败回退直连（2026-12-23 The Hindu 修复）", () => {
  const realFetch = globalThis.fetch;
  const prevProxy = process.env.RSS_PROXY_URL;
  let proxy: net.Server | null = null;

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (proxy) {
      await new Promise<void>((resolve) => proxy!.close(() => resolve()));
      proxy = null;
    }
    if (prevProxy === undefined) delete process.env.RSS_PROXY_URL;
    else process.env.RSS_PROXY_URL = prevProxy;
    invalidateProxyCache();
  });

  test("CONNECT 200 后 TLS 握手被出口掐断：回退直连成功，不误判代理不可用", async () => {
    let connects = 0;
    let tlsHellos = 0;
    proxy = net.createServer((sock) => {
      let head = "";
      sock.on("data", (chunk) => {
        head += chunk.toString("latin1");
        if (head.startsWith("CONNECT ") && head.includes("\r\n\r\n")) {
          connects++;
          sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          head = "";
          return;
        }
        // 之后的字节是隧道上的 TLS ClientHello：立刻掐断连接，模拟代理
        // 出口到目标站的 TLS 握手被重置/中止
        if (head.length > 0) {
          tlsHellos++;
          sock.destroy();
        }
      });
      sock.on("error", () => {});
    });
    await new Promise<void>((resolve) => proxy!.listen(0, "127.0.0.1", resolve));
    const port = (proxy!.address() as net.AddressInfo).port;
    process.env.RSS_PROXY_URL = `http://127.0.0.1:${port}`;
    invalidateProxyCache();

    const direct: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      direct.push(String(input));
      return new Response(
        `<html><head><title>Fallback direct fetch works after proxy TLS abort</title></head>` +
          `<body><article><p>${"This paragraph is long enough for the direct fallback reader path to accept it. ".repeat(4)}</p></article></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as unknown as typeof fetch;

    const target =
      "https://www.thehindu.com/news/international/fallback-tls-test/article1.ece";
    const r = await resolveArticleUrl(target);
    expect(r.status).toBe("ok");
    expect(connects).toBe(1); // 先走了代理隧道
    expect(tlsHellos).toBeGreaterThanOrEqual(1); // 确实卡在 TLS 握手
    expect(direct).toEqual([target]); // 握手失败后回退直连并成功
  });
});