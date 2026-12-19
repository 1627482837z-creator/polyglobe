import { describe, expect, test } from "bun:test";
import { ReaderMemory, readerDocumentKey, readWithOneReconnect, canKeepReaderSnapshot, type ReaderFetchError } from "../../client/src/readerContinuity";
const err = (status: number, extra?: Partial<ReaderFetchError>) =>
  Object.assign(new Error("read failed"),{httpStatus:status,...extra});
const opts = () => ({active:()=>true,online:()=>true,onReconnect:()=>{},delay:async()=>{}});

describe("reader continuity", () => {
  test("a cutover 502 reconnects once without losing the current read", async () => {
    let calls=0,reconnects=0;
    const result=await readWithOneReconnect(async()=>{if(++calls===1)throw err(502);return "same article";},
      {...opts(),onReconnect:()=>{reconnects++;}});
    expect(result).toBe("same article");
    expect([calls,reconnects]).toEqual([2,1]);
    calls=0;
    await expect(readWithOneReconnect(async()=>{calls++;throw err(502);},opts())).rejects.toThrow("read failed");
    expect(calls).toBe(2);
  });
  test("publisher blocks and negative cache are never auto-retried", async () => {
    for (const failure of [err(401),err(402),err(403),err(429),err(404),err(502,{category:"network",cachedFailure:true}),err(503,{hasRetryAfter:true})]) {
      let calls=0;
      await expect(readWithOneReconnect(async()=>{calls++;throw failure;},opts())).rejects.toThrow("read failed");
      expect(calls).toBe(1);
    }
    expect(canKeepReaderSnapshot(err(403))).toBe(false);
    expect(canKeepReaderSnapshot(err(502,{category:"network",cachedFailure:true}))).toBe(true);
  });
  test("closing or changing article during the wait cancels reconnect", async () => {
    let active=true,calls=0;
    await expect(readWithOneReconnect(async()=>{calls++;throw err(504);},
      {...opts(),active:()=>active,delay:async()=>{active=false;}})).rejects.toThrow("read failed");
    expect(calls).toBe(1);
  });
  test("same article keeps scroll; new publication never uses old prose", () => {
    const mem=new ReaderMemory<string>();
    const a={url:"https://example.com/story",title:"One",publicationId:"v1"};
    const key=readerDocumentKey(a);
    mem.save(key,"earlier successful response",16);
    mem.move(key,612);
    expect(mem.get(key)?.top).toBe(612);
    expect(mem.get(readerDocumentKey({...a,publicationId:"v2"}))).toBeUndefined();
    mem.forget(key);
    expect(mem.get(key)).toBeUndefined();
  });
});
