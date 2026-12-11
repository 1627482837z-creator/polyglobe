/**
 * 响应体 charset 解码（直连与代理两条路径共用，2026-12-11 统一）。
 *
 * 背景：直连路径原本在 resolveUrl.ts 里按响应头 charset → meta
 * charset → UTF-8 解码，基本完整；代理路径 proxyFetch.ts 却强制
 * UTF-8，本地走代理看 GBK / Shift_JIS / EUC-KR 站必乱码。现把
 * 解码抽到这里，两条路径都走 decodeBuffer。
 *
 * 顺序：响应头 charset → 前 16KB 的 meta charset（旧版只扫 4KB，
 * meta 靠后时会漏）→ UTF-8。解完若替换符 � 比例异常（说明声明
 * 的 charset 多半是错的，或根本没声明），依次试 gb18030 /
 * shift_jis / euc-kr，取 � 最少的那个；正常页面不触发试解。
 */

const META_SCAN_BYTES = 16 * 1024;
/** � 占比超过此值才怀疑解错了编码（正常文章几乎不会出现 �）。 */
const REPLACEMENT_RATIO_THRESHOLD = 0.005;
const FALLBACK_CHARSETS = ["gb18030", "shift_jis", "euc-kr"];

export function detectCharset(buf: Buffer, contentType: string | null): string {
  const fromHeader = contentType?.match(/charset=([\w-]+)/i)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const head = buf.subarray(0, META_SCAN_BYTES).toString("latin1");
  const fromMeta =
    head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ??
    head.match(/charset=([\w-]+)/i)?.[1];
  return (fromMeta ?? "utf-8").toLowerCase();
}

function tryDecode(buf: Buffer, charset: string): string | null {
  try {
    return new TextDecoder(charset as unknown as "utf-8").decode(buf);
  } catch {
    return null;
  }
}

function replacementRatio(s: string): number {
  if (!s.length) return 0;
  let n = 0;
  for (const ch of s) if (ch === "\uFFFD") n++;
  return n / s.length;
}

export function decodeBuffer(buf: Buffer, contentType: string | null): string {
  const charset = detectCharset(buf, contentType);
  const text = tryDecode(buf, charset) ?? tryDecode(buf, "utf-8") ?? "";
  const ratio = replacementRatio(text);
  if (ratio <= REPLACEMENT_RATIO_THRESHOLD) return text;
  // 声明的编码解出一堆 �：多半声明错了或没声明，试常见东亚编码择优。
  let best = text;
  let bestRatio = ratio;
  for (const candidate of FALLBACK_CHARSETS) {
    if (candidate === charset) continue;
    const decoded = tryDecode(buf, candidate);
    if (decoded === null) continue;
    const r = replacementRatio(decoded);
    if (r < bestRatio) {
      best = decoded;
      bestRatio = r;
      if (r === 0) break;
    }
  }
  return best;
}
