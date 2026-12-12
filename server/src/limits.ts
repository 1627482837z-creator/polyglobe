/**
 * 响应大小上限（R-04，2026-12-10）。
 *
 * 旧问题：除 `resolveUrl.ts` 的直连路径外，其余抓取路径（代理隧道、
 * RSS 直连、`res.text()`）都不限制响应体大小，恶意/异常大的响应会把
 * 内存打满；响应头大小也没有上限，代理路径 `readHead` 会一直攒到
 * `\r\n\r\n` 才停。
 *
 * 统一口径：响应体 2MB、响应头 64KB，超了直接失败，不截断后假装成功。
 *
 * V2（2026-12-12，正文可读率）：默认 2MB 不变（RSS/Google News/TLE 等
 * 全部路径照旧）；只有站内阅读的文章页允许有界流式续读——审计实测
 * CNN 解压后 2.93MB、CNN Arabic 4.85/5.26MB（压缩仅 516-680KB）、
 * Live Science 2.01MB，都是内嵌 JSON/脚本撑大的正常新闻页。故文章页
 * 解压后硬上限 6MB（覆盖实测最大 5.26MB 并留余量）、压缩上限 2MB
 * （约为实测压缩体积 3 倍，低压缩比页面也不会误杀）；读到 6MB 立即
 * 停并标记 truncated，正文质量校验（article.ts）不过则如实降级。
 * 解压炸弹靠解压后流式上限兜底：无论压缩比多高，内存里最多攒 6MB
 * 就取消读取；压缩侧有 Content-Length 时先行校验，无 CL（chunked）
 * 时实际传输量也被解压上限反向约束（不可压缩内容压缩≈解压≤6MB，
 * 高压缩内容线缆量更小）。
 */
export const MAX_BODY_BYTES = 2_000_000;
export const MAX_HEADERS_BYTES = 64 * 1024;
/** 文章页专用：解压后硬上限（依据见文件头 V2 说明）。 */
export const MAX_ARTICLE_BODY_BYTES = 6_000_000;
/** 文章页专用：压缩后上限（Content-Length 可见时校验）。 */
export const MAX_ARTICLE_COMPRESSED_BYTES = 2_000_000;
/** 文章页并发抓取上限：4 × 6MB 缓冲 ≈ 24MB，解析为同步 CPU 天然串行。 */
export const MAX_CONCURRENT_ARTICLE_FETCHES = 4;

export class ResponseTooLargeError extends Error {
  status = 502;
  constructor(what: string) {
    super(`${what}超过上限（响应体 ≤2MB、响应头 ≤64KB），未抓取`);
    this.name = "ResponseTooLargeError";
  }
}

/** 校验一组响应头（Bun fetch 的 Headers）总大小是否超 64KB。 */
export function checkResponseHeaders(headers: Headers): void {
  let size = 0;
  headers.forEach((v, k) => {
    size += k.length + v.length + 4;
  });
  if (size > MAX_HEADERS_BYTES) {
    throw new ResponseTooLargeError("响应头");
  }
}

export type CappedReadResult = {
  buf: Buffer;
  /** true = 读到上限即停，body 不完整（仅 allowTruncate 时可能） */
  truncated: boolean;
  /** 实际保留的字节数（= buf.length） */
  bytes: number;
};

/**
 * 流式读一个 ReadableStream，硬上限 maxBytes：
 * - allowTruncate=false（默认口径）：超限立即取消并抛 ResponseTooLargeError；
 * - allowTruncate=true（文章页 V2）：保留前 maxBytes、取消剩余读取，
 *   返回 truncated=true，由调用方做正文质量校验，不假装完整。
 * 无论哪种，内存里攒的字节数都不超过 maxBytes + 一个 chunk。
 */
export async function readStreamCapped(
  body: ReadableStream<Uint8Array>,
  opts: {
    maxBytes: number;
    allowTruncate?: boolean;
    what?: string;
    /** 总读取超时（防慢滴漏占住并发位）；超时取消并抛 aborted 错误 */
    timeoutMs?: number;
  },
): Promise<CappedReadResult> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const deadline =
    opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : Infinity;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await reader.cancel().catch(() => {});
      throw new Error("The operation was aborted");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { done, value } = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        if (Number.isFinite(remaining)) {
          timer = setTimeout(
            () => reject(new Error("The operation was aborted")),
            remaining,
          );
        }
      }),
    ]).catch(async (err) => {
      await reader.cancel().catch(() => {});
      throw err;
    }).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (done) break;
    if (size + value.byteLength > opts.maxBytes) {
      const keep = opts.maxBytes - size;
      if (keep > 0) chunks.push(value.subarray(0, keep));
      await reader.cancel().catch(() => {});
      if (!opts.allowTruncate) {
        throw new ResponseTooLargeError(opts.what ?? "响应体");
      }
      const buf = Buffer.concat(chunks);
      return { buf, truncated: true, bytes: buf.length };
    }
    size += value.byteLength;
    chunks.push(value);
  }
  const buf = Buffer.concat(chunks);
  return { buf, truncated: false, bytes: buf.length };
}

/**
 * 带上限读完一个 fetch Response 的 body（流式读，超 2MB 立即取消，
 * 不等整个 body 到齐）。返回 Buffer。默认口径不变。
 */
export async function readBodyCapped(
  res: Response,
  what = "响应体",
): Promise<Buffer> {
  checkResponseHeaders(res.headers);
  if (!res.body) throw new Error("响应体为空");
  const { buf } = await readStreamCapped(res.body, {
    maxBytes: MAX_BODY_BYTES,
    what,
  });
  return buf;
}

/**
 * 文章页专用有界读取（V2）：解压后 ≤6MB、压缩 ≤2MB 双上限。
 * Bun fetch 自动解压，reader 读到的即解压后字节；Content-Encoding
 * 非 identity 且 Content-Length（压缩体积）超 2MB 时不读 body 直接失败。
 * identity 时 CL 即解压体积，超 6MB 走截断而非预先拒绝。
 */
export async function readArticleBodyCapped(
  res: Response,
  timeoutMs = 15_000,
): Promise<CappedReadResult> {
  checkResponseHeaders(res.headers);
  if (!res.body) throw new Error("响应体为空");
  const encoding = (res.headers.get("content-encoding") ?? "").toLowerCase();
  const cl = Number(res.headers.get("content-length"));
  if (
    encoding &&
    encoding !== "identity" &&
    Number.isFinite(cl) &&
    cl > MAX_ARTICLE_COMPRESSED_BYTES
  ) {
    await res.body.cancel().catch(() => {});
    throw new ResponseTooLargeError("原文页面（压缩后）");
  }
  return readStreamCapped(res.body, {
    maxBytes: MAX_ARTICLE_BODY_BYTES,
    allowTruncate: true,
    what: "原文页面",
    timeoutMs,
  });
}

/**
 * 有界并发信号量：最多 limit 个同时执行，超出的排队；排队超过
 * timeoutMs 返回 null（调用方如实降级，不无限堆积请求/内存）。
 */
export class BoundedSemaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private limit: number) {}
  /** 返回 release 函数；排队超时返回 null。release 幂等。 */
  async acquire(timeoutMs: number): Promise<(() => void) | null> {
    if (this.active >= this.limit || this.waiters.length > 0) {
      const ok = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          const i = this.waiters.indexOf(wake);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(false);
        }, timeoutMs);
        const wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
        this.waiters.push(wake);
      });
      if (!ok) return null;
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    };
  }
  get activeCount(): number {
    return this.active;
  }
  get waitingCount(): number {
    return this.waiters.length;
  }
}

/** 校验一段已攒好的原始响应头文本（代理隧道路径用）是否超 64KB。 */
export function checkRawHeadSize(head: string): void {
  if (Buffer.byteLength(head, "latin1") > MAX_HEADERS_BYTES) {
    throw new ResponseTooLargeError("响应头");
  }
}
