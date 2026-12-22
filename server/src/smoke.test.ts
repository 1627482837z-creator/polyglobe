import { createHash } from "node:crypto";
/**
 * 接口冒烟测试（P1-5 最小集，功能相关）：拉起一个真实服务端进程
 * （隔离数据库 + 隔离端口），验证 globe-data（含 refreshing/pending）
 * 与 mark-channel-read（按影响行数返回）。
 * 安全项（鉴权、SSRF、安全响应头）已按用户决定暂停，不做、不测。
 * 不触发真实新闻刷新（refresh-news 会拉 34 个 RSS，太慢且依赖外网——
 * 互斥锁由 news.test.ts 的单元测试覆盖）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { readerHealth } from "./readerHealth";

const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_DIR = mkdtempSync(join(tmpdir(), "polyglobe-smoke-"));

let proc: ReturnType<typeof Bun.spawn> | null = null;

async function waitReady(): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) {
        const check = new Database(DB_DIR+"/app.db",{readonly:true});
        try { if (check.query("SELECT 1 FROM vf_candidates LIMIT 1").get()) return; }
        finally { check.close(); }
      }
    } catch {
      /* 未起来，继续等 */
    }
    if (Date.now() > deadline) throw new Error("冒烟测试服务器 30 秒未就绪");
    await new Promise((r) => setTimeout(r, 500));
  }
}

beforeAll(async () => {
  proc = Bun.spawn(["bun", "server/src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_PATH: `${DB_DIR}/app.db`,
      RSS_PROXY_URL: "",
      VERIFY_QUEUE_ENABLED:"0",
      ENTRY_REFRESH:"off",
      NODE_ENV:"test",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitReady();
});

afterAll(async () => {
  proc?.kill();
  await proc?.exited;
  proc = null;
  rmSync(DB_DIR, { recursive: true, force: true, maxRetries: 3 });
});

test("来源诊断按线上去重口径聚合，不写观察记录、不改变原接口", async () => {
  const ordinary = await (await fetch(`${BASE}/api/source-health`)).json();
  expect(ordinary).not.toHaveProperty("reader");
  const snapshot = await (await fetch(`${BASE}/api/globe-data`)).json() as {channels: {items: unknown[]}[]};
  const conn = new Database(`${DB_DIR}/app.db`);
  try {
    conn.run("DELETE FROM reader_observation_snapshots");
    const r = await fetch(`${BASE}/api/source-health?reader=1`);
    expect(r.status).toBe(200);
    const { reader } = await r.json() as {reader: ReturnType<typeof readerHealth>};
    expect(reader.channels.length).toBe(34);
    expect(reader.overall.total).toBe(snapshot.channels.flatMap(c => c.items).length);
    expect(reader.sources.reduce((n, s) => n + s.total, 0)).toBe(reader.overall.total);
    expect(conn.query("SELECT count(*) n FROM reader_observation_snapshots").get()).toEqual({ n: 0 });
  } finally { conn.close(); }
});

test("公开详情拒绝旧 403 和 RSS 正文，传标题或 force 也不能绕过", async () => {
  const conn = new Database(`${DB_DIR}/app.db`);
  const url = "https://rss-fixture.example.org/railway", source = "Fixture Daily", title = "Station access changes";
  const now = Date.now();
  const paragraphs = [
    "The station will add new ramps to the main entrance. ",
    "Workers will renew the footbridge above the tracks. ",
    "The council will publish this month's timetable online. ",
  ].map(p => p.repeat(5).trim());
  try {
    conn.run(`INSERT INTO article_verdicts (url_key, verdict, category, http_status, checked_at, expires_at)
      VALUES (?, 'failed', 'blocked', 403, ?, ?)`, [url, now, now + 3600_000]);
    conn.run(`INSERT INTO feed_bodies (url_key, title, source, paragraphs_json, fetched_at, summary_kind)
      VALUES (?, ?, ?, ?, ?, 'rss-body')`, [url, title, source, JSON.stringify(paragraphs), now]);
  } finally { conn.close(); }
  const params = new URLSearchParams({ url, title, source });
  const read = () => fetch(`${BASE}/api/article?${params}`);
  const ok = await read();
  expect(ok.status).toBe(404);
  params.set("force","1");
  expect((await read()).status).toBe(404);
  expect((await fetch(BASE+"/api/resolve-url?"+params)).status).toBe(404);
  expect(await (await fetch(BASE+"/api/related-article?"+params)).json()).toEqual({related:null});
  expect((await fetch(BASE+"/api/track-view", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({channelId:"global",url,title:"未发布的自填标题"}),
  })).status).toBe(404);
  expect(await (await fetch(BASE+"/api/hot-topics")).json()).toMatchObject({topics:[]});
});

describe("GET /api/globe-data", () => {
  test("返回 34 个频道（内置种子快照已加载），带 refreshing/pending", async () => {
    const r = await fetch(`${BASE}/api/globe-data`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      unchanged?: boolean;
      refreshing?: boolean;
      pending?: boolean;
      hasData?: boolean;
      channels?: { id: string }[];
    };
    expect(body.unchanged).toBe(false); // 完整载荷里 unchanged 显式为 false
    expect(body.hasData).toBe(false);
    expect(body.pending).toBe(false);
    expect(typeof body.refreshing).toBe("boolean");
    expect(body.channels?.length).toBe(34);
  });

  test("since=当前 version 返回 unchanged", async () => {
    const r1 = await fetch(`${BASE}/api/globe-data`);
    const b1 = (await r1.json()) as { version: string };
    const r2 = await fetch(`${BASE}/api/globe-data?since=${encodeURIComponent(b1.version)}`);
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as { unchanged?: boolean };
    expect(b2.unchanged).toBe(true);
  });
});

describe("POST /api/mark-channel-read", () => {
  test("未知频道 404", async () => {
    const r = await fetch(`${BASE}/api/mark-channel-read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelId: "no-such-channel" }),
    });
    expect(r.status).toBe(404);
  });

  test("原始快照未读不影响已发布集合", async () => {
    // 种子快照导出时已清零 NEW（首次打开不应满屏 NEW），直接在隔离库里
    // 给 cn 写一条未读，再调接口验证“按影响行数返回”的语义。
    const db = new Database(`${DB_DIR}/app.db`);
    db.run(
      "UPDATE channel_snapshots SET has_new = 1, new_urls_json = ? WHERE channel_id = 'cn'",
      [JSON.stringify(["https://example.com/seed-item"])],
    );
    db.close();
    const r = await fetch(`${BASE}/api/mark-channel-read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelId: "cn" }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { ok: boolean; channelId: string; updated: number };
    expect(body.ok).toBe(true);
    expect(body.channelId).toBe("cn");
    expect(body.updated).toBe(0);
    // 再读一次：已无未读，updated=0
    const r2 = await fetch(`${BASE}/api/mark-channel-read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelId: "cn" }),
    });
    const body2 = (await r2.json()) as { updated: number };
    expect(body2.updated).toBe(0);
  });

  test("读后 globe-data 里 cn 的 hasNew 已清除", async () => {
    const r = await fetch(`${BASE}/api/globe-data`);
    const body = (await r.json()) as {
      channels: { id: string; hasNew: boolean }[];
    };
    const cn = body.channels.find((c) => c.id === "cn");
    expect(cn?.hasNew).toBe(false);
  });
});

test("link-only publisher policy blocks direct body and translation endpoints without network",async()=>{
  const url="https://news.yahoo.co.jp/pickup/1234567", source="Yahoo!ニュース", title="Yahoo original link fixture", claim="https://news.yahoo.co.jp";
  const fp=createHash("sha256").update(JSON.stringify([url,title,source,claim])).digest("hex");
  const conn=new Database(DB_DIR+"/app.db");
  try {
    const now=Date.now();
    conn.run("INSERT INTO vf_candidates(fingerprint,url_key,title,source,claim,discovered) VALUES(?,?,?,?,?,?)",[fp,url,title,source,claim,now]);
    conn.run("INSERT INTO vf_members(channel,fingerprint,metadata,seen) VALUES(?,?,?,?)",["jp",fp,JSON.stringify({rank:1,url,canonicalUrl:url}),now]);
    const data=await (await fetch(BASE+"/api/globe-data")).json() as any;
    expect(data.channels.find((c:any)=>c.id==="jp").items.find((i:any)=>i.url===url).readerState).toBe("publisher-only");
    for(const force of ["0","1"]){
      const r=await fetch(BASE+"/api/article?"+new URLSearchParams({url,force}));
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({code:"publisher-only"});
    }
    const r=await fetch(BASE+"/api/translate-article",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({url,targetLang:"zh-Hans"})});
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({code:"publisher-only"});
    expect(conn.query("SELECT count(*) AS n FROM article_verdicts WHERE url_key=?").get(url)).toEqual({n:0});
  } finally {
    conn.run("DELETE FROM vf_members WHERE fingerprint=?",[fp]);
    conn.run("DELETE FROM vf_candidates WHERE fingerprint=?",[fp]);conn.close();
  }
});
