export type TransState =
  | { status: "pending" }
  | { status: "ok"; text: string }
  | { status: "failed" };

/** 新快照版本：保留 ok/pending，只清 failed 让其有机会重试。 */
export function pruneFailedTranslations(
  state: Record<string, TransState>,
): Record<string, TransState> {
  const next: Record<string, TransState> = {};
  for (const [k, v] of Object.entries(state)) {
    if (v.status !== "failed") next[k] = v;
  }
  return next;
}

/** 增量补翻：只挑还没有任何状态的条目。 */
export function missingTranslationItems<T extends { url: string }>(
  items: T[],
  state: Record<string, TransState>,
): T[] {
  return items.filter((it) => !(it.url in state));
}

/**
 * 阅读器正文译文缓存（2026-12-19 Ethan：译好退出再点进来显示原文）。
 * 此前译文只存在阅读器组件状态里，关闭/重开即被重置，只能再点一次
 * “翻译正文”去服务端取缓存。前端按条目标识+目标语言缓存译文段落，
 * 重开同一篇直接套上译文（仍可切回原文），不重复请求、不耗额度。
 * 仅内存缓存（刷新页面后由服务端缓存兜底），上限 30 篇防无限增长。
 */
export const READER_TRANSLATION_CACHE_MAX = 30;

export function readerTranslationKey(
  item: { storyId?: string | null; publicationId?: string | null; url: string },
  targetLang: string,
): string {
  return `${targetLang}\n${item.storyId || item.publicationId || item.url}`;
}

export function rememberReaderTranslation(
  cache: Map<string, string[]>,
  key: string,
  translated: string[],
): void {
  cache.delete(key);
  cache.set(key, translated);
  while (cache.size > READER_TRANSLATION_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
