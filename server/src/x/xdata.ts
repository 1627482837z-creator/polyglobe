/**
 * xdataapi.io 最小生产客户端（X 模块独立使用，不影响新闻主链）。
 * Key 只从环境变量读取，绝不写日志、不进入响应。
 */

export const XDATA_BASE = "https://api.xdataapi.io";

export interface XDataMeta {
  httpStatus: number;
  creditsCharged: number;
  balanceRemaining: number | null;
  cache: string | null;
  requestId: string | null;
  items: number | null;
  latencyMs: number;
  retryAfterSec: number | null;
}

export interface XDataResult<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; status: number; retryAfterSec?: number };
  meta: XDataMeta;
}

export interface XDataRequestOptions {
  apiKey: string;
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  baseUrl?: string;
}

function toNumberOrNull(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
}

export async function xdataRequest<T>(opts: XDataRequestOptions): Promise<XDataResult<T>> {
  const started = Date.now();
  const baseMeta = (status: number): XDataMeta => ({
    httpStatus: status,
    creditsCharged: 0,
    balanceRemaining: null,
    cache: null,
    requestId: null,
    items: null,
    latencyMs: Date.now() - started,
    retryAfterSec: null,
  });
  if (!opts.apiKey || !opts.apiKey.trim()) {
    return { ok: false, error: { code: "missing_key", message: "XDATA_API_KEY 未配置", status: 0 }, meta: baseMeta(0) };
  }
  const url = new URL(opts.path, opts.baseUrl ?? XDATA_BASE);
  const fetchFn = opts.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(url.toString(), {
      method: opts.method ?? "GET",
      headers: {
        "x-api-key": opts.apiKey.trim(),
        accept: "application/json",
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
    });
  } catch (err) {
    const e = err as Error;
    return {
      ok: false,
      error: {
        code: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "network_error",
        message: e?.message ?? String(err),
        status: 0,
      },
      meta: baseMeta(0),
    };
  }

  const latencyMs = Date.now() - started;
  const headerNum = (name: string): number | null => toNumberOrNull(res.headers.get(name));
  let payload: any = null;
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  const retryAfterSec = headerNum("retry-after");
  const meta: XDataMeta = {
    httpStatus: res.status,
    creditsCharged: toNumberOrNull(payload?.credits_charged) ?? headerNum("x-credits-charged") ?? 0,
    balanceRemaining: toNumberOrNull(payload?.balance_remaining) ?? headerNum("x-balance-remaining"),
    cache: typeof payload?.cache === "string" ? payload.cache : res.headers.get("x-cache"),
    requestId: typeof payload?.request_id === "string" ? payload.request_id : res.headers.get("x-request-id"),
    items: toNumberOrNull(payload?.items),
    latencyMs,
    retryAfterSec,
  };

  if (!res.ok) {
    const code = typeof payload?.error?.code === "string" ? payload.error.code : `http_${res.status}`;
    const message = typeof payload?.error?.message === "string" ? payload.error.message : `HTTP ${res.status}`;
    return { ok: false, error: { code, message, status: res.status, retryAfterSec: retryAfterSec ?? undefined }, meta };
  }
  if (payload === null) {
    return { ok: false, error: { code: "invalid_json", message: "响应不是 JSON", status: res.status }, meta };
  }
  return { ok: true, data: payload as T, meta };
}

export interface XDataUser {
  id: string;
  handle: string;
  name?: string;
  followers?: number;
  verified?: boolean;
  protected?: boolean;
  profile_image_url?: string;
  profile_image_url_https?: string;
  created_at?: string;
  collected_at?: string;
}

export interface XDataTweet {
  id: string;
  text?: string;
  url?: string;
  lang?: string;
  created_at?: string;
  collected_at?: string;
  author_id?: string;
  author?: XDataUser;
  likes?: number;
  retweets?: number;
  replies?: number;
  quotes?: number;
  views?: number;
  bookmarks?: number;
  is_retweet?: boolean;
  is_quote?: boolean;
  is_reply?: boolean;
  retweeted_id?: string;
  quoted_id?: string;
}