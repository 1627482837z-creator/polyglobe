// 列表稳定合并（2026-12-19 Ethan：全球头条条数/排序/徽章跳动）。
// 快照切换时保留上一份列表中仍存在的条目顺序（rank 按旧序重排），
// 新条目追加在频道末尾，消失条目移除；字段（徽章状态等）用新快照。
// 这样滚动位置与可见顺序不因版本切换重排，新内容不抢占正在看的位置。
type Item = { storyId?: string; url: string; rank: number };
type Chan<I extends Item> = { id: string; items: I[] };

const keyOf = (i: Item) => i.storyId || i.url;

export function mergeStableChannels<I extends Item, C extends Chan<I>>(
  prev: C[] | undefined,
  next: C[],
): C[] {
  if (!prev?.length) return next;
  const prevById = new Map(prev.map((c) => [c.id, c]));
  return next.map((chan) => {
    const old = prevById.get(chan.id);
    if (!old?.items.length) return chan;
    const nextByKey = new Map(chan.items.map((i) => [keyOf(i), i]));
    const merged: I[] = [];
    for (const oldItem of old.items) {
      const fresh = nextByKey.get(keyOf(oldItem));
      if (fresh) {
        merged.push({ ...fresh, rank: merged.length + 1 });
        nextByKey.delete(keyOf(oldItem));
      }
    }
    for (const item of chan.items) {
      if (nextByKey.has(keyOf(item))) merged.push({ ...item, rank: merged.length + 1 });
    }
    return { ...chan, items: merged };
  });
}
