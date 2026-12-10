/**
 * 响应大小上限（R-04，2026-12-10）。
 *
 * 旧问题：除 `resolveUrl.ts` 的直连路径外，其余抓取路径（代理隧道、
 * RSS 直连、`res.text()`）都不限制响应体大小，恶意/异常大的响应会把
 * 内存打满；响应头大小也没有上限，代理路径 `readHead` 会一直攒到
 * `\r\n\r\n` 才停。
 *
 * 统一口径：响应体 2MB、响应头 64KB，超了直接失败，不截断后假装成功。
 */
export const MAX_BODY_BYTES = 2_000_000;
export const MAX_HEADERS_BYTES = 64 * 1024;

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

/**
 * 带上限读完一个 fetch Response 的 body（流式读，超 2MB 立即取消，
 * 不等整个 body 到齐）。返回 Buffer。
 */
export async function readBodyCapped(
  res: Response,
  what = "响应体",
): Promise<Buffer> {
  checkResponseHeaders(res.headers);
  if (!res.body) throw new Error("响应体为空");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ResponseTooLargeError(what);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** 校验一段已攒好的原始响应头文本（代理隧道路径用）是否超 64KB。 */
export function checkRawHeadSize(head: string): void {
  if (Buffer.byteLength(head, "latin1") > MAX_HEADERS_BYTES) {
    throw new ResponseTooLargeError("响应头");
  }
}
