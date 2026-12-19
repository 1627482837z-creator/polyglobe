/** Local, bounded read continuity. No persistent article storage or extra background polling. */
export const READER_CACHE_MAX = 12;
const READER_CACHE_TTL_MS = 10 * 60_000;

export function readerDocumentKey(item: { url: string; publicationId?: string; title: string }) {
  return JSON.stringify([item.url,item.publicationId ?? null,item.title]);
}

type MemoryEntry<T> = { article: T; top: number; savedAt: number };
export class ReaderMemory<T> {
  private map = new Map<string,MemoryEntry<T>>();
  get(key: string, now = Date.now()) {
    const entry = this.map.get(key);
    if (entry && now - entry.savedAt <= READER_CACHE_TTL_MS) return entry;
    this.map.delete(key);
  }
  forget(key: string) { this.map.delete(key); }
  save(key: string, article: T, top: number, now = Date.now()) {
    this.map.delete(key);
    this.map.set(key,{article,top,savedAt:now});
    if (this.map.size > READER_CACHE_MAX) this.map.delete(this.map.keys().next().value!);
  }
  move(key: string, top: number) {
    const entry = this.get(key);
    if (entry) entry.top = Math.max(0,top);
  }
}

export type ReaderFetchError = Error & {
  code?: string; category?: string; httpStatus?: number; cachedFailure?: boolean; hasRetryAfter?: boolean;
};
function canRetry(e: ReaderFetchError, online: boolean) {
  if (!online || e.name === "AbortError" || e.cachedFailure || e.hasRetryAfter) return false;
  // A named article/API error is not evidence of a platform cutover.
  // No automatic retry for publisher denial, paywalls, or upstream failure.
  if (e.httpStatus !== undefined) {
    return [502,503,504].includes(e.httpStatus) && !e.category &&
      (!e.code || String(e.code) === String(e.httpStatus));
  }
  return e instanceof TypeError;
}
export function canKeepReaderSnapshot(e: ReaderFetchError) {
  return e.name !== "AbortError" && ([502,503,504].includes(e.httpStatus ?? 0) ||
    (e.httpStatus === undefined && e instanceof TypeError));
}
export async function readWithOneReconnect<T>(
  attempt: () => Promise<T>,
  opts: { active: () => boolean; online: () => boolean; onReconnect: () => void; delay?: () => Promise<void> },
): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (!opts.active() || !canRetry(e as ReaderFetchError,opts.online())) throw e;
    opts.onReconnect();
    await (opts.delay ?? (() => new Promise<void>(resolve => setTimeout(resolve,2200))))();
    if (!opts.active() || !opts.online()) throw e;
    return attempt(); // exactly one retry; never forces a cache refresh
  }
}
