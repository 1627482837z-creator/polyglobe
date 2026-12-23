/**
 * RSS 拉取走本地代理（Clash Verge 等）的 CONNECT 隧道实现。
 *
 * 背景（2026-12-04，用户 Windows 实测）：Bun 的 fetch 不走 Windows 系统代理，
 * 服务端直连 news.google.com 会一直挂起，直到 20 秒超时被 AbortController 掐断
 *（`The operation was aborted.`），34 个频道全部失败、库里没有快照，页面显示 0 条。
 * 而 Bun 1.4.4 的 fetch 也无视 HTTPS_PROXY / HTTP_PROXY 环境变量（云电脑实测：
 * 指向无效代理的环境变量不改变 fetch 行为，仍直连成功），所以“设环境变量”这条路走不通，
 * 必须在代码里显式走代理。
 *
 * 实现：对 https 目标先与本地 HTTP 代理建立 TCP 连接，发送 CONNECT 建隧道，
 * 再在隧道上做 TLS 握手、发 HTTP/1.1 GET、解析响应（含 chunked 解码与 3xx 跟随）。
 * 只依赖 node:net / node:tls，不依赖外部 curl 二进制，Docker 里也能用。
 *
 * 代理地址来源（按优先级）：
 * 1. 环境变量 RSS_PROXY_URL（显式指定；设为空字符串 = 彻底关闭代理、只走直连）
 * 2. 环境变量 HTTPS_PROXY / HTTP_PROXY（显式指定）
 * 3. 自动识别：依次探测本机常见代理端口（见 CANDIDATE_PORTS），第一个能对
 *    news.google.com:443 返回 CONNECT 200 的端口即采用；都探测不到则回退直连。
 *    这样用户只要打开 Clash Verge（默认 7890，或改过端口也在候选里）就能跑，
 *    不用再手动配端口。
 */
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import { checkRawHeadSize, MAX_BODY_BYTES, ResponseTooLargeError } from "./limits";
import { decodeBuffer } from "./charset";

export type ProxyConfig = {
  host: string;
  port: number;
  username?: string;
  password?: string;
};

/** 本机常见代理端口（按 Clash 系默认端口优先）。 */
const CANDIDATE_PORTS = [
  7890, // Clash / Clash Verge 默认混合端口
  7891,
  7892,
  7893,
  7897,
  10809, // v2rayN 等
  10808,
  8080,
  1080,
  3128,
  65533, // 用户 Clash 自定义端口（2026-12-04 加）
];

/** 探测目标：能 CONNECT 通 news.google.com 才算可用代理。 */
const PROBE_HOST = "news.google.com";
const PROBE_PORT = 443;

function parseProxyUrl(raw: string): ProxyConfig | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    console.warn(`[rss] 代理地址无效（${trimmed}），本次不使用代理`);
    return null;
  }
  if (u.protocol !== "http:") {
    console.warn(
      `[rss] 只支持 http:// 类型的代理地址（${trimmed}），本次不使用代理`,
    );
    return null;
  }
  return {
    host: u.hostname,
    port: Number(u.port) || 8080,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

/**
 * 显式配置：RSS_PROXY_URL / HTTPS_PROXY / HTTP_PROXY。
 * 返回 undefined 表示三个变量都没设——走自动识别；返回 null 表示显式关闭代理。
 */
function getExplicitProxyConfig(): ProxyConfig | null | undefined {
  if (process.env.RSS_PROXY_URL !== undefined) {
    return parseProxyUrl(process.env.RSS_PROXY_URL);
  }
  if (process.env.HTTPS_PROXY !== undefined) {
    return parseProxyUrl(process.env.HTTPS_PROXY);
  }
  if (process.env.HTTP_PROXY !== undefined) {
    return parseProxyUrl(process.env.HTTP_PROXY);
  }
  return undefined;
}

/** 探测一个本机端口是不是能用的 HTTP 代理：TCP 能连上且 CONNECT 返回 200。 */
async function probeHttpProxy(port: number): Promise<boolean> {
  const sock = net.connect(port, "127.0.0.1");
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sock.once("connect", resolve);
        sock.once("error", reject);
      }),
      800,
      () => sock.destroy(),
    );
    sock.write(
      `CONNECT ${PROBE_HOST}:${PROBE_PORT} HTTP/1.1\r\n` +
        `Host: ${PROBE_HOST}:${PROBE_PORT}\r\n` +
        `Proxy-Connection: close\r\n\r\n`,
    );
    const { head } = await readHead(sock, 3000);
    return /^HTTP\/1\.[01] 200/.test(head);
  } catch {
    return false;
  } finally {
    sock.destroy();
  }
}

/** 依次探测候选端口，返回第一个可用的代理；都不可用返回 null。 */
async function detectProxy(): Promise<ProxyConfig | null> {
  for (const port of CANDIDATE_PORTS) {
    if (await probeHttpProxy(port)) {
      console.log(`[rss] 自动识别到本地代理端口：${port}`);
      return { host: "127.0.0.1", port };
    }
  }
  console.log("[rss] 未识别到本地代理，将回退直连");
  return null;
}

let cachedProxy: ProxyConfig | null | undefined;
let detecting: Promise<ProxyConfig | null> | null = null;
/** 本次代理配置的来源：explicit（环境变量指定）/ auto（自动识别）/ none（直连）。 */
let proxyOrigin: "explicit" | "auto" | "none" = "none";

/**
 * 解析本次要用的代理配置（带缓存）。
 * 显式环境变量优先；都没设则自动识别本机代理端口；识别不到回退直连（null）。
 */
export async function resolveProxyConfig(): Promise<ProxyConfig | null> {
  if (cachedProxy !== undefined) return cachedProxy;
  if (detecting) return detecting;
  detecting = (async () => {
    const explicit = getExplicitProxyConfig();
    if (explicit !== undefined) {
      proxyOrigin = explicit ? "explicit" : "none";
      cachedProxy = explicit;
      return explicit;
    }
    const found = await detectProxy();
    proxyOrigin = found ? "auto" : "none";
    cachedProxy = found;
    return found;
  })();
  try {
    return await detecting;
  } finally {
    detecting = null;
  }
}

/** 代理隧道失败后调用：清空缓存，下次拉取重新识别（代理软件可能刚打开/刚换端口）。 */
export function invalidateProxyCache(): void {
  cachedProxy = undefined;
}

export function describeProxy(
  proxy: ProxyConfig | null,
  origin: "explicit" | "auto" | "none" = proxyOrigin,
): string {
  if (!proxy) return "未启用（直连）";
  const how =
    origin === "auto"
      ? "自动识别"
      : origin === "explicit"
        ? "环境变量指定"
        : "";
  return `${proxy.host}:${proxy.port}${how ? `（${how}）` : ""}`;
}

/** 隧道本身没建立（代理连不上、拒绝 CONNECT、代理要求认证等）。调用方可回退直连。 */
export class ProxyTunnelError extends Error {}

/**
 * 隧道已建立（代理 CONNECT 成功），但隧道上的 TLS 握手失败/超时（代理出口到
 * 目标站的 TLS 被重置、握手被中途掐断等，截图里 The Hindu 的
 * "The operation was aborted" 即此类）。代理本身没坏，调用方应回退直连再试，
 * 但不要因此把代理判死（invalidateProxyCache）。
 */
export class ProxyTlsError extends Error {}

/** 隧道 TLS 握手单独的时间上限：整段 remaining() 可能还剩十几秒，握手卡死
 *  会把抓取时间预算全吃光、没余量回退直连；8 秒内握不上就交给直连。 */
export const PROXY_TLS_HANDSHAKE_TIMEOUT_MS = 8_000;

/** 超时错误：与直连路径的 AbortController 保持同一文案，便于日志对照。 */
function abortError(): Error {
  return new Error("The operation was aborted");
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(abortError());
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 从 socket 上读到连续两个 CRLF（HTTP 响应头结束），返回头文本与头后多余字节。 */
function readHead(
  sock: net.Socket,
  timeoutMs: number,
): Promise<{ head: string; leftover: Buffer }> {
  return withTimeout(
    new Promise<{ head: string; leftover: Buffer }>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        // R-04：响应头超过 64KB 直接失败，不无限攒下去
        if (buf.length > 64 * 1024) {
          sock.removeListener("data", onData);
          reject(new ResponseTooLargeError("响应头"));
          sock.destroy();
          return;
        }
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        sock.removeListener("data", onData);
        const head = buf.subarray(0, idx).toString("latin1");
        checkRawHeadSize(head);
        resolve({
          head,
          leftover: Buffer.from(buf.subarray(idx + 4)),
        });
      };
      sock.on("data", onData);
      sock.once("error", reject);
      sock.once("close", () => reject(new Error("代理连接在响应前关闭")));
    }),
    timeoutMs,
    () => sock.destroy(),
  );
}

/** 解析 HTTP 响应头：状态码、是否为 chunked、content-length、Location、Retry-After。 */
function parseHeaders(head: string): {
  status: number;
  chunked: boolean;
  contentLength: number | null;
  location: string | null;
  contentType: string | null;
  contentEncoding: string | null;
  retryAfterMs: number | null;
} {
  const lines = head.split("\r\n");
  const status = Number(lines[0]?.match(/^HTTP\/1\.[01] (\d+)/)?.[1] ?? 0);
  let chunked = false;
  let contentLength: number | null = null;
  let location: string | null = null;
  let contentType: string | null = null;
  let contentEncoding: string | null = null;
  let retryAfterMs: number | null = null;
  for (const line of lines.slice(1)) {
    const [k, ...rest] = line.split(":");
    const v = rest.join(":").trim();
    const key = k.trim().toLowerCase();
    if (key === "transfer-encoding" && /chunked/i.test(v)) chunked = true;
    if (key === "content-length") contentLength = Number(v) || null;
    if (key === "location") location = v;
    if (key === "content-type") contentType = v;
    if (key === "content-encoding") contentEncoding = v.toLowerCase();
    if (key === "retry-after") retryAfterMs = parseRetryAfterMs(v);
  }
  return { status, chunked, contentLength, location, contentType, contentEncoding, retryAfterMs };
}

/** 代理路径的 HTTP 状态错误：message 保持 `HTTP <status>` 旧格式（调用方有正则匹配），
 *  另带 status / retryAfterMs 供需要区分 429 退避的调用方（Google News 解析）使用。 */
export class ProxyHttpError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null = null, readonly responsePrefix = "") {
    super(`HTTP ${status}`);
    this.name = "ProxyHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Retry-After: seconds or HTTP date. Ignore malformed values, bound storage. */
export function parseRetryAfterMs(raw: string | null, now = Date.now()): number | null {
  const s = raw?.trim();
  if (!s) return null;
  const ms = /^\d+$/.test(s) ? Number(s) * 1000
    : /^[a-z]{3}, \d{2} [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/i.test(s) ? Date.parse(s) - now : NaN;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 30 * 86400_000) : null;
}

/** chunked 传输编码解码，返回原始字节（charset 解码在 decodeBuffer 做）。 */
export function decodeChunked(body: Buffer, capped = false): Buffer {
  const parts: Buffer[] = [];
  let rest = body;
  let guard = 0;
  for (;;) {
    const eol = rest.indexOf("\r\n");
    if (eol === -1) {
      if (capped) break;
      throw new Error("代理分块响应缺少结束块");
    }
    const token = rest.subarray(0,eol).toString("latin1").split(";")[0].trim();
    const size = parseInt(token,16);
    if (!/^[\da-f]+$/i.test(token) || !Number.isSafeInteger(size)) throw new Error("代理响应分块长度无效");
    if (!size) {
      const trailers = rest.subarray(eol+2);
      if (!capped && trailers.indexOf("\r\n") !== 0 && trailers.indexOf("\r\n\r\n") < 0)
        throw new Error("代理分块响应尾部不完整");
      break;
    }
    const end=eol+2+size;
    if (capped && end+2>rest.length) {
      parts.push(rest.subarray(eol+2,end));
      break;
    }
    if (end+2>rest.length || rest[end]!==13 || rest[end+1]!==10)
      throw new Error("代理响应分块提前中断");
    parts.push(rest.subarray(eol+2,end));
    rest = rest.subarray(end+2);
    if (++guard > 100000) throw new Error("代理响应分块过多");
  }
  return Buffer.concat(parts);
}

/**
 * 有界解压（V2）：流式解 gzip/deflate/br，解压后硬上限 maxBytes，
 * 读到上限即停。allowTruncate 时返回已解出的前 maxBytes 并标记
 * truncated；否则抛 ResponseTooLargeError。解压炸弹在此被截断，
 * 内存最多攒 maxBytes + 一个 chunk。
 */
export function decompressCapped(
  buf: Buffer,
  encoding: string,
  maxBytes: number,
  allowTruncate: boolean,
): Promise<{ buf: Buffer; truncated: boolean }> {
  const stream =
    encoding === "gzip"
      ? zlib.createGunzip()
      : encoding === "deflate"
        ? zlib.createInflate()
        : encoding === "br"
          ? zlib.createBrotliDecompress()
          : null;
  if (!stream) return Promise.resolve({ buf, truncated: false });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (truncated: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ buf: Buffer.concat(chunks), truncated });
    };
    stream.on("data", (c: Buffer) => {
      if (size + c.length > maxBytes) {
        const keep = maxBytes - size;
        if (keep > 0) chunks.push(c.subarray(0, keep));
        stream.destroy();
        if (allowTruncate) finish(true);
        else if (!settled) {
          settled = true;
          reject(new ResponseTooLargeError("响应体（解压后）"));
        }
        return;
      }
      size += c.length;
      chunks.push(c);
    });
    stream.on("end", () => finish(false));
    stream.on("error", (err) => {
      // 截断的压缩流解到一半报错：已解出足够内容且允许截断时按截断处理
      if (allowTruncate && size > 0) finish(true);
      else if (!settled) {
        settled = true;
        reject(err);
      }
    });
    stream.end(buf);
  });
}

export type ProxyFetchResult = {
  text: string;
  finalUrl: string;
  contentType: string | null;
  /** V2：读到上限即停，body 不完整 */
  truncated: boolean;
  /** 解压后保留字节数 */
  bytes: number;
};

/**
 * 经 HTTP 代理 CONNECT 隧道拉取一个 https URL 的全文。
 * 隧道建不起来抛 ProxyTunnelError（调用方可回退直连）；
 * 隧道已建但目标拉取失败直接抛错（直连大概率同样不通，不再浪费一次超时）。
 * 3xx 最多跟随 3 次（仅 GET；POST 的 3xx 按 HTTP 错误抛，不自动重发请求体）；
 * 总耗时受 timeoutMs 约束，超时抛 `The operation was aborted`。
 * R-04：响应体超过 2MB 直接失败。
 * opts 为 2026-12-12 Google News 解析加的可选扩展（method/body/headers），
 * 不传时与旧版 GET 行为完全一致。
 */
export async function fetchTextViaProxy(
  targetUrl: string,
  proxy: ProxyConfig,
  timeoutMs: number,
  opts: {
    method?: "GET" | "POST";
    body?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<string> {
  const { text } = await fetchTextViaProxyDetailed(targetUrl, proxy, timeoutMs, opts);
  return text;
}

/**
 * 同 fetchTextViaProxy，另支持 V2 文章页有界读取：
 * opts.maxBodyBytes 解压后硬上限（默认 2MB 口径不变）、
 * opts.compressedMaxBytes 压缩上限、opts.allowTruncate 读到上限即停
 * 并标记 truncated（默认超限抛 ResponseTooLargeError）、
 * opts.acceptEncoding 时请求 gzip/deflate/br 并有界解压。
 * socket 读取本身也设原始字节上限（上限 + 响应头/分块开销余量），
 * 不再把整个响应无界攒进内存后才检查大小。
 */
export async function fetchTextViaProxyDetailed(
  targetUrl: string,
  proxy: ProxyConfig,
  timeoutMs: number,
  opts: {
    method?: "GET" | "POST";
    body?: string;
    headers?: Record<string, string>;
    maxBodyBytes?: number;
    compressedMaxBytes?: number;
    allowTruncate?: boolean;
    acceptEncoding?: boolean;
    validateRedirect?: (url: string) => void;
    article?: boolean;
  } = {},
): Promise<ProxyFetchResult> {
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES;
  const allowTruncate = opts.allowTruncate ?? false;
  const method = opts.method ?? "GET";
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  let url = targetUrl;

  for (let hop = 0; hop <= 3; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:") {
      throw new Error(`代理拉取只支持 https 地址：${url}`);
    }
    const targetPort = Number(u.port) || 443;
    const targetHost = u.hostname;

    // ---- 1. 连代理 ----
    const sock = net.connect(proxy.port, proxy.host);
    try {
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          sock.once("connect", resolve);
          sock.once("error", reject);
        }),
        Math.min(5000, remaining()),
        () => sock.destroy(),
      );
    } catch (err) {
      sock.destroy();
      throw new ProxyTunnelError(
        `连不上代理 ${proxy.host}:${proxy.port}（${(err as Error).message}）`,
      );
    }

    // ---- 2. CONNECT 建隧道 ----
    try {
      const auth =
        proxy.username !== undefined
          ? `Proxy-Authorization: Basic ${Buffer.from(
              `${proxy.username}:${proxy.password ?? ""}`,
            ).toString("base64")}\r\n`
          : "";
      sock.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
          `Host: ${targetHost}:${targetPort}\r\n` +
          auth +
          `Proxy-Connection: keep-alive\r\n\r\n`,
      );
      const { head, leftover } = await readHead(sock, remaining());
      const status = Number(head.match(/^HTTP\/1\.[01] (\d+)/)?.[1] ?? 0);
      if (status !== 200) {
        throw new ProxyTunnelError(
          `代理拒绝 CONNECT ${targetHost}:${targetPort}（HTTP ${status}）`,
        );
      }
      if (leftover.length > 0) {
        // 极少数代理会把隧道数据和 200 响应粘在一个包里，先推回 socket 再握手。
        try {
          sock.unshift(leftover);
        } catch {
          /* 忽略：该代理实现下不会出现粘包 */
        }
      }
    } catch (err) {
      sock.destroy();
      if (err instanceof ProxyTunnelError) throw err;
      throw new ProxyTunnelError(
        `与代理 ${proxy.host}:${proxy.port} 建隧道失败（${(err as Error).message}）`,
      );
    }

    // ---- 3. 隧道上 TLS 握手 ----
    let secure: tls.TLSSocket;
    try {
      secure = tls.connect({
        socket: sock,
        // servername 不能是 IP 字面量（Bun 会直接抛错）；IP 目标不设 servername。
        ...(net.isIP(targetHost) ? {} : { servername: targetHost }),
        ALPNProtocols: ["http/1.1"],
      });
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          secure.once("secureConnect", resolve);
          secure.once("error", reject);
        }),
        Math.min(remaining(), PROXY_TLS_HANDSHAKE_TIMEOUT_MS),
        () => secure.destroy(),
      );
    } catch (err) {
      sock.destroy();
      throw new ProxyTlsError(
        `经代理到 ${targetHost} 的 TLS 握手失败（${(err as Error).message}）`,
      );
    }

    // ---- 4. 发 GET、读完整响应 ----
    try {
      const path = `${u.pathname}${u.search}` || "/";
      const extraHeaders = Object.entries(opts.headers ?? {})
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join("");
      const reqBody =
        method === "POST" && opts.body !== undefined
          ? Buffer.from(opts.body, "utf8")
          : null;
      secure.write(
        `${method} ${path} HTTP/1.1\r\n` +
          `Host: ${targetHost}\r\n` +
          `User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36\r\n` +
          (opts.article ? "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8\r\n"
            : "Accept: application/rss+xml, application/xml, text/xml, */*\r\n") +
          (opts.acceptEncoding ? `Accept-Encoding: gzip, deflate, br\r\n` : "") +
          extraHeaders +
          (reqBody ? `Content-Length: ${reqBody.length}\r\n` : "") +
          `Connection: close\r\n\r\n`,
      );
      if (reqBody) secure.write(reqBody);
      // 原始字节上限：解压上限 + 64KB 响应头 + 64KB chunked 框架余量。
      // 压缩响应原始量通常远小于解压量，此上限同时约束线缆/内存；
      // 超过即停读（截断模式保留已读部分，非截断模式抛超限）。
      const rawCap = maxBodyBytes + 128 * 1024;
      let rawTruncated = false;
      const raw = await withTimeout(
        new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let total = 0;
          secure.on("data", (c: Buffer) => {
            if (total + c.length > rawCap) {
              const keep = rawCap - total;
              if (keep > 0) chunks.push(c.subarray(0, keep));
              rawTruncated = true;
              secure.destroy();
              if (allowTruncate) resolve(Buffer.concat(chunks));
              else reject(new ResponseTooLargeError("响应体"));
              return;
            }
            total += c.length;
            chunks.push(c);
          });
          secure.once("end", () => resolve(Buffer.concat(chunks)));
          secure.once("error", reject);
        }),
        remaining(),
        () => secure.destroy(),
      );
      const text = raw.toString("latin1");
      const sep = text.indexOf("\r\n\r\n");
      if (sep === -1) throw new Error("代理返回的响应没有完整响应头");
      const { status, chunked, contentLength, location, contentType, contentEncoding, retryAfterMs } =
        parseHeaders(text.slice(0, sep));
      if (method === "GET" && status >= 300 && status < 400 && location && hop < 3) {
        url = new URL(location, url).toString();
        opts.validateRedirect?.(url);
        continue;
      }
      if (status < 200 || status >= 300) {
        // Google News can return a traffic restriction page with HTTP 503.
        const prefix = status === 503 && targetHost === "news.google.com"
          ? text.slice(sep + 4, sep + 4 + 4096) : "";
        throw new ProxyHttpError(status, retryAfterMs, prefix);
      }
      let bodyBuf: Buffer = raw.subarray(sep + 4);
      if (!rawTruncated && !chunked && contentLength !== null && bodyBuf.length < contentLength)
        throw new Error("代理响应提前中断，未收到完整正文");
      if (!rawTruncated && contentLength !== null) {
        bodyBuf = bodyBuf.subarray(0, contentLength);
      }
      // chunked 解码（截断时 decodeChunked 只取完整/已有部分，不编造）
      if (chunked) bodyBuf = decodeChunked(bodyBuf,rawTruncated);
      const encoded =
        contentEncoding && contentEncoding !== "identity"
          ? contentEncoding
          : null;
      // 压缩上限（V2 双上限之一）：压缩体积超限直接失败，不解压
      if (
        encoded &&
        opts.compressedMaxBytes !== undefined &&
        bodyBuf.length > opts.compressedMaxBytes
      ) {
        throw new ResponseTooLargeError("响应体（压缩后）");
      }
      let truncated = rawTruncated;
      if (encoded) {
        const out = await decompressCapped(
          bodyBuf,
          encoded,
          maxBodyBytes,
          allowTruncate,
        );
        bodyBuf = out.buf;
        truncated = truncated || out.truncated;
      } else if (bodyBuf.length > maxBodyBytes) {
        // R-04 默认口径：超限直接失败；V2 文章页截断保留前 maxBodyBytes
        if (!allowTruncate) throw new ResponseTooLargeError("响应体");
        bodyBuf = bodyBuf.subarray(0, maxBodyBytes);
        truncated = true;
      }
      // charset 解码与直连共用 decodeBuffer（响应头 → meta → UTF-8，
      // � 异常时试 gb18030/shift_jis/euc-kr）：旧版这里强制 UTF-8，
      // 走代理看 GBK/Shift_JIS 站必乱码（2026-12-11 修）。
      return {
        text: decodeBuffer(bodyBuf, contentType),
        finalUrl: url, contentType,
        truncated,
        bytes: bodyBuf.length,
      };
    } finally {
      secure.destroy();
    }
  }
  throw new Error("重定向次数过多");
}
