import { isPublisherOnly } from "./domainAliases";
import { describe, expect, test } from "bun:test";
import {
  canonicalOutletDomain,
  domainConsistency,
  hostOf,
  normalizeHost,
} from "./domainAliases";

describe("domainAliases 阶段1.5 别名登记", () => {
  test("三组已实证别名判 alias，不报 mismatch", () => {
    expect(domainConsistency("feeds.bbci.co.uk", "www.bbc.com")).toBe("alias");
    expect(domainConsistency("francetvinfo.fr", "franceinfo.fr")).toBe("alias");
    expect(domainConsistency("abcnews.go.com", "abcnews.com")).toBe("alias");
  });

  test("同域名/子域名 consistent", () => {
    expect(domainConsistency("apnews.com", "apnews.com")).toBe("consistent");
    expect(domainConsistency("onet.pl", "wiadomosci.onet.pl")).toBe("consistent");
    expect(domainConsistency("news.cctv.com", "cctv.com")).toBe("consistent");
  });

  test("未登记对不上如实 mismatch，缺失 unknown", () => {
    expect(domainConsistency("bbc.com", "cnn.com")).toBe("mismatch");
    expect(domainConsistency(null, "bbc.com")).toBe("unknown");
    expect(domainConsistency("bbc.com", undefined)).toBe("unknown");
  });

  test("别名正名到 canonical，未登记原样", () => {
    expect(canonicalOutletDomain("feeds.bbci.co.uk")).toBe("bbc.com");
    expect(canonicalOutletDomain("www.francetvinfo.fr")).toBe("franceinfo.fr");
    expect(canonicalOutletDomain("abcnews.go.com")).toBe("abcnews.com");
    expect(canonicalOutletDomain("wiadomosci.onet.pl")).toBe("wiadomosci.onet.pl");
    expect(canonicalOutletDomain(null)).toBeNull();
  });

  test("hostOf/normalizeHost 非法输入 null", () => {
    expect(hostOf("https://www.bbc.com/persian/articles/x")).toBe("bbc.com");
    expect(hostOf("not a url")).toBeNull();
    expect(normalizeHost("localhost")).toBeNull();
  });
});


test("Yahoo pickup is link-only, not real Yahoo articles or other publishers",()=>{
  expect(isPublisherOnly("https://news.yahoo.co.jp/pickup/6607155")).toBe(true);
  expect(isPublisherOnly("https://news.yahoo.co.jp/articles/84983d2c9857375bb2f31310842974d7ad96c4cb")).toBe(false);
  expect(isPublisherOnly("https://other.example.org/pickup/6607155")).toBe(false);
  expect(isPublisherOnly("https://ikon.mn/n/example")).toBe(true);
});
