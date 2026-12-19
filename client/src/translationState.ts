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
