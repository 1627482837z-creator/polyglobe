import { translateArticle, validateArticleTranslateInput, type TranslateArticleResult } from "../translate";
import type { XStore } from "./store";

type Translator = typeof translateArticle;
type Result = { status: number; body: { ok: boolean; translated?: string[]; provider?: string; fromCache?: boolean; error?: string } };

/** Only translates an existing visible X post, never arbitrary client text or URLs. */
export class XTranslationService {
  private active: Promise<Result> | null = null;
  private activeKey = "";
  private nextAt = 0;
  constructor(private translate: Translator = translateArticle, private now = Date.now) {}
  async run(store: Pick<XStore, "queryRecentPosts">, input: unknown): Promise<Result> {
    const fail = (status: number, error: string): Result => ({ status, body: { ok: false, error } });
    if (!input || typeof input !== "object") return fail(400, "请求格式错误");
    const {postId, targetLang} = input as {postId?:unknown;targetLang?:unknown};
    if (typeof postId !== "string" || !/^\d{1,22}$/.test(postId) || (targetLang !== "zh-Hans" && targetLang !== "en"))
      return fail(400, "动态 ID 或目标语言无效");
    const post = store.queryRecentPosts(150, this.now()).find(p => p.postId === postId);
    if (!post) return fail(404, "原帖已不在当前动态范围内，请查看原帖");
    const paragraphs = post.text.split(/\r?\n/).map(p=>p.trim()).filter(Boolean);
    if (post.text.length > 6000 || validateArticleTranslateInput(paragraphs))
      return fail(400, "原帖过长或无可翻译内容，请查看原帖");
    const key = JSON.stringify([postId,post.text,targetLang]);
    if (this.active) return this.activeKey === key ? this.active : fail(429, "正在处理另一条翻译，请稍后重试");
    if (this.now() < this.nextAt) return fail(429, "翻译请求过于频繁，请稍后重试");
    this.activeKey = key;
    const task = (async (): Promise<Result> => {
      try {
        const r: TranslateArticleResult = await this.translate(post.url, paragraphs, targetLang, post.lang ?? "en");
        if (!r.ok || !r.translated.length || r.provider === "none")
          return fail(503, "暂未获得译文，原帖已保留");
        // A post changed during the request must not receive the previous text's translation.
        if (store.queryRecentPosts(150, this.now()).find(p=>p.postId===postId)?.text !== post.text)
          return fail(409, "原帖已更新，请重新打开后翻译");
        return {status:200,body:{ok:true,translated:r.translated,provider:r.provider,fromCache:r.fromCache}};
      } catch { return fail(503, "翻译服务暂不可用，原帖已保留"); }
    })();
    this.active=task;
    try { return await task; } finally { if(this.active===task){this.active=null;this.activeKey="";this.nextAt=this.now()+2000;} }
  }
}
