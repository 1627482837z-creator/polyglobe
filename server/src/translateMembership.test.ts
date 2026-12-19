import { describe, expect, test } from "bun:test";
import {
  createReadingLeases,
  findSnapshotMember,
  pickReadUrl,
  type MemberItem,
} from "./translateMembership";

const storyId = "a".repeat(64);
const tengri: MemberItem = {
  storyId,
  title: "Kyrgyzstan aims to become electricity exporter, Japarov says",
  source: "Tengrinews",
  url: "https://tengrinews.kz/world_news/kyrgyzstan-aims-123/",
  canonicalUrl: "https://www.tengrinews.kz/world_news/kyrgyzstan-aims-123",
};

describe("翻译成员校验（2026-12-19 误报已下线修复）", () => {
  test("storyId 认人：URL 形态变了也命中", () => {
    const r = findSnapshotMember([tengri], {
      storyId,
      itemUrls: ["https://example.com/changed"],
    });
    expect(r.ok && r.via).toBe("storyId");
  });

  test("itemUrls 规范化比较：www/尾斜杠/协议差异命中", () => {
    for (const u of [
      "https://tengrinews.kz/world_news/kyrgyzstan-aims-123",
      "http://www.tengrinews.kz/world_news/kyrgyzstan-aims-123/",
    ]) {
      const r = findSnapshotMember([tengri], { itemUrls: [u] });
      expect(r.ok && r.via).toBe("url");
    }
  });

  test("不同文章不误认，失败原因是不在当前列表而非已下线", () => {
    const r = findSnapshotMember([tengri], {
      storyId: "b".repeat(64),
      itemUrls: ["https://tengrinews.kz/world_news/other-456/"],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("not-in-snapshot");
      expect(r.message).not.toContain("已下线");
    }
  });

  test("非法 storyId 且无 URL 时单独报标识无效", () => {
    const r = findSnapshotMember([tengri], { storyId: "nope" });
    expect(!r.ok && r.code).toBe("invalid-story-id");
  });

  test("阅读租约：条目轮换出快照后凭 storyId 仍可认人，过期单独报错", () => {
    const leases = createReadingLeases(30 * 60_000);
    leases.remember(tengri, 1_000);
    const hit = leases.recall(storyId, 1_000 + 10 * 60_000);
    expect(hit?.ok && hit.via).toBe("reading-lease");
    if (hit?.ok) expect(pickReadUrl(hit.item)).toBe(tengri.canonicalUrl);
    const expired = leases.recall(storyId, 1_000 + 31 * 60_000);
    expect(expired && !expired.ok && expired.code).toBe("reading-lease-expired");
    expect(leases.recall("c".repeat(64), 1_000)).toBeNull();
  });

  test("只有 Google News 中转链接时无可抓取原文链接", () => {
    expect(
      pickReadUrl({ title: "t", source: "s", url: "https://news.google.com/rss/articles/x" }),
    ).toBeNull();
  });
});
