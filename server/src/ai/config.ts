/**
 * AI 精选层配置（B1）。全部从环境变量读取，未配 key 时整层关闭（off），不发请求。
 *
 * 模型：智谱 GLM-4.7-Flash（OpenAI 兼容接口），调用时 thinking:{type:"disabled"}。
 * 超时、并发、最小间隔、预算、熔断参数都有保守默认值，可被环境变量覆盖。
 */

export type AiEnv = Record<string, string | undefined>;

export const AI_DEFAULTS = {
  base: "https://open.bigmodel.cn/api/paas/v4",
  model: "glm-4.7-flash",
  temperature: 0.2,
  maxTokens: 1200,
  timeoutMs: 25_000,
  maxConcurrency: 1,
  minIntervalMs: 1_500,
  budgetPerMinute: 2,
  budgetPerHour: 20,
  budgetPerDay: 200,
  /** 连续 429 达到该次数后进入 busy 冷却 */
  busyThreshold: 3,
  busyBaseMs: 60_000,
  busyMaxMs: 900_000,
  /** 熔断：窗口内失败次数达到上限 → 打开 openMs → 半开单探针 */
  circuitWindowMs: 300_000,
  circuitFailureLimit: 10,
  circuitOpenMs: 300_000,
  /** 半开探针的租约：期间其他调用一律拒绝 */
  probeLeaseMs: 30_000,
  /** 鉴权失败（401/403）后的暂停时长：期间同一 Key 不再发请求，换 Key 立即解除 */
  authBlockMs: 30 * 60_000,
  /** pending 回执超过该时长视为 unknown 自动放行 */
  unknownAfterMs: 30 * 60_000,
  cacheTtlMs: 24 * 3600_000,
} as const;

export type AiConfig = {
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  maxConcurrency: number;
  minIntervalMs: number;
  budgetPerMinute: number;
  budgetPerHour: number;
  budgetPerDay: number;
  busyThreshold: number;
  busyBaseMs: number;
  busyMaxMs: number;
  circuitWindowMs: number;
  circuitFailureLimit: number;
  circuitOpenMs: number;
  probeLeaseMs: number;
  authBlockMs: number;
  unknownAfterMs: number;
  cacheTtlMs: number;
};

function intEnv(env: AiEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function aiConfig(env: AiEnv = process.env): AiConfig {
  const apiKey = env.AI_API_KEY?.trim() ?? "";
  const disabled = env.AI_ENABLED?.trim().toLowerCase() === "false";
  return {
    enabled: !!apiKey && !disabled,
    apiKey,
    baseUrl: (env.AI_API_BASE?.trim() || AI_DEFAULTS.base).replace(/\/+$/, ""),
    model: env.AI_MODEL?.trim() || AI_DEFAULTS.model,
    temperature: AI_DEFAULTS.temperature,
    maxTokens: intEnv(env, "AI_MAX_TOKENS", AI_DEFAULTS.maxTokens),
    timeoutMs: intEnv(env, "AI_TIMEOUT_MS", AI_DEFAULTS.timeoutMs),
    maxConcurrency: Math.max(1, intEnv(env, "AI_MAX_CONCURRENCY", AI_DEFAULTS.maxConcurrency)),
    minIntervalMs: intEnv(env, "AI_MIN_INTERVAL_MS", AI_DEFAULTS.minIntervalMs),
    budgetPerMinute: intEnv(env, "AI_BUDGET_PER_MINUTE", AI_DEFAULTS.budgetPerMinute),
    budgetPerHour: intEnv(env, "AI_BUDGET_PER_HOUR", AI_DEFAULTS.budgetPerHour),
    budgetPerDay: intEnv(env, "AI_BUDGET_PER_DAY", AI_DEFAULTS.budgetPerDay),
    busyThreshold: AI_DEFAULTS.busyThreshold,
    busyBaseMs: AI_DEFAULTS.busyBaseMs,
    busyMaxMs: AI_DEFAULTS.busyMaxMs,
    circuitWindowMs: AI_DEFAULTS.circuitWindowMs,
    circuitFailureLimit: AI_DEFAULTS.circuitFailureLimit,
    circuitOpenMs: AI_DEFAULTS.circuitOpenMs,
    probeLeaseMs: AI_DEFAULTS.probeLeaseMs,
    authBlockMs: intEnv(env, "AI_AUTH_BLOCK_MS", AI_DEFAULTS.authBlockMs),
    unknownAfterMs: AI_DEFAULTS.unknownAfterMs,
    cacheTtlMs: intEnv(env, "AI_CACHE_TTL_MS", AI_DEFAULTS.cacheTtlMs),
  };
}
/** X-only public-post providers. Fixed official endpoints; no user-controlled URL or paid fallback model.
 * Keep all normal AI budgets, gate and validation. Credentials never travel to another provider.
 */
export type XAiProvider = "groq" | "cloudflare" | "openrouter" | "siliconflow";
const SILICONFLOW_FREE_BASE="https://api.siliconflow.cn/v1";
export const SILICONFLOW_FREE_MODEL="Qwen/Qwen2.5-7B-Instruct";
// Official free input+output, JSON mode: https://www.siliconflow.cn/models/Qwen%2FQwen2.5-7B-Instruct
// Reuse AI3 only when its configured endpoint is the matching official CN service.
// Never consume the separately configured, potentially paid AI3_MODEL.
function siliconFlowFreeKey(env:AiEnv):string|undefined {
  if(env.X_AI_SILICONFLOW_ENABLED?.trim().toLowerCase()==="false")return undefined;
  const dedicated=env.SILICONFLOW_API_KEY?.trim();
  if(dedicated)return dedicated;
  return env.AI3_API_BASE?.trim().replace(/\/+$/,"")===SILICONFLOW_FREE_BASE ? env.AI3_API_KEY?.trim():undefined;
}
export function xAiProviders(env: AiEnv): XAiProvider[] {
  if (env.AI_ENABLED?.trim().toLowerCase() === "false") return [];
  return (["groq","cloudflare","siliconflow","openrouter"] as const).filter(p => {
    if (p === "siliconflow") return !!siliconFlowFreeKey(env);
    if (p === "cloudflare") return !!env.CLOUDFLARE_API_TOKEN?.trim() && /^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "");
    return !!(p === "groq" ? env.GROQ_API_KEY : env.OPENROUTER_API_KEY)?.trim();
  });
}

export function xProviderEnv(env: AiEnv, provider: XAiProvider): AiEnv {
  if(provider==="siliconflow") return {...env,AI_API_KEY:siliconFlowFreeKey(env)??"",AI_API_BASE:SILICONFLOW_FREE_BASE,AI_MODEL:SILICONFLOW_FREE_MODEL};
  if (provider === "cloudflare") {
    const id = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
    const valid = /^[a-f0-9]{32}$/i.test(id);
    return {...env,AI_API_KEY:valid ? env.CLOUDFLARE_API_TOKEN : "",
      AI_API_BASE: "https://api.cloudflare.com/client/v4/accounts/" + (valid ? id : "invalid") + "/ai/v1",
      AI_MODEL:"@cf/google/gemma-4-26b-a4b-it"};
  }
  return {
    ...env,
    AI_API_KEY: provider === "groq" ? env.GROQ_API_KEY : env.OPENROUTER_API_KEY,
    AI_API_BASE: provider === "groq" ? "https://api.groq.com/openai/v1" : "https://openrouter.ai/api/v1",
    AI_MODEL: provider === "groq" ? "qwen/qwen3.8-27b" : "openrouter/free",
  };
}


/** News fallback is confined to public snapshot metadata (selection and grouping). */
export type NewsAiRoute = "primary" | Exclude<XAiProvider,"siliconflow">;
export function newsAiRoutes(env:AiEnv):NewsAiRoute[] {
  const routes:NewsAiRoute[]=aiConfig(env).enabled?["primary"]:[];
  if (env.AI_ENABLED?.trim().toLowerCase()==="false" || env.AI_NEWS_FALLBACK_ENABLED?.trim().toLowerCase()==="false") return routes;
  const available=xAiProviders(env);
  // Prefer the text-oriented alternatives. Cloudflare is last while its output quality is being evaluated.
  for (const p of ["groq","openrouter","cloudflare"] as const) if(available.includes(p)) routes.push(p);
  return routes;
}
export function newsAiEnabled(env:AiEnv=process.env):boolean {return newsAiRoutes(env).length>0;}
