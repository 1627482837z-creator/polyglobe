/**
 * 阶段2.3 解释层标注规范与逐句依据展示组件（纯前端，无 LLM）。
 *
 * 四级内容分级，永不混排冒充：
 *  1. 新闻事实：媒体名标注（卡片/正文既有口径，不在本组件重复）
 *  2. 媒体摘要：「摘要」标（既有 summaryOnly notice 口径）
 *  3. 背景解释·AI 生成：本组件，AI 标 + 逐句依据 + 生成时间 + 模型名
 *  4. 系统统计：口径说明（计数行既有口径）
 *
 * 逐句溯源（PLAN-2.1 缺口1）：每句独立 basis，依据默认折叠，
 * 展开看 sourceExcerpt（材料逐字摘录）/ publisher / sourceUrl。
 * 无依据句服务端已剔除、不下发；本组件对缺 evidence 的句子
 * 再次拒绝渲染（前端最后一道门，不确定即不展示）。
 * whyItMatters 无影响依据时服务端下发固定文案「影响范围尚不明确」，
 * 标注为系统固定文案，不挂 basis、不冒充分析。
 *
 * 开关：服务端 EXPLAIN_ENABLED 默认关；关时条目不带 explanation
 * 字段，本组件不渲染，全站与阶段1一致。2.1b 生成接入前恒为空。
 */
import { useState } from "react";

export type ExplanationEvidence = {
  basisId: string;
  /** 材料快照逐字摘录（非事后重抓，审计链以快照为准） */
  sourceExcerpt: string;
  sourceUrl: string;
  publisher: string;
};

export type ExplanationSentence = {
  sentenceId: string;
  kind: "background" | "whyItMatters";
  text: string;
  basisIds: string[];
  evidence: ExplanationEvidence[];
  /** 系统固定文案（如「影响范围尚不明确」）：非 AI 推断，不挂 basis */
  fixed?: boolean;
};

export type EventExplanation = {
  sentences: ExplanationSentence[];
  confidence: "high" | "medium" | "low";
  model: string;
  generatedAt: string;
  /** 单一来源例外路径标注 */
  singleSource?: boolean;
  /** 不同媒体报道存在出入（冲突并列，不合并确定结论） */
  hasConflict?: boolean;
};

/** 信息不足固定文案：无可靠材料时明说，不生成。 */
export const EXPLAIN_INSUFFICIENT_TEXT = "当前可用信息不足，暂不提供背景解释。";
export const EXPLAIN_WHY_FIXED_TEXT = "影响范围尚不明确";

const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨"];

function SentenceRow({ sentence, index }: { sentence: ExplanationSentence; index: number }) {
  const [open, setOpen] = useState(false);
  // 前端最后一道门：非固定文案句缺逐句依据 → 拒绝展示，不降级放行
  if (!sentence.fixed && sentence.evidence.length === 0) return null;
  return (
    <p className="explain-sentence">
      {sentence.kind === "whyItMatters" && <span className="explain-kind">为什么重要：</span>}
      {sentence.text}
      {sentence.fixed ? (
        <span className="explain-fixed-tag">（系统固定文案，非 AI 推断）</span>
      ) : (
        <button
          type="button"
          className="explain-basis-btn"
          aria-expanded={open}
          title="展开本句依据：材料逐字摘录、媒体与原文链接"
          onClick={() => setOpen((v) => !v)}
        >
          {CIRCLED[index] ?? `[${index + 1}]`}
        </button>
      )}
      {open &&
        sentence.evidence.map((ev) => (
          <span key={ev.basisId} className="explain-evidence">
            「{ev.sourceExcerpt}」——{ev.publisher}{" "}
            <a href={ev.sourceUrl} target="_blank" rel="noreferrer">
              原文
            </a>
          </span>
        ))}
    </p>
  );
}

/**
 * 背景解释区：挂阅读弹窗与详情卡，不进头条流。
 * explanation 缺失（开关关/未生成）时不渲染；
 * insufficient=true 时只显示信息不足固定文案。
 */
export function ExplanationBlock({
  explanation,
  insufficient,
}: {
  explanation?: EventExplanation | null;
  insufficient?: boolean;
}) {
  if (!explanation && !insufficient) return null;
  if (!explanation || explanation.sentences.length === 0) {
    return (
      <div className="explain-block" role="note">
        <span className="badge-external">背景解释</span>
        <p className="explain-insufficient">{EXPLAIN_INSUFFICIENT_TEXT}</p>
      </div>
    );
  }
  return (
    <div className="explain-block" role="note">
      <div className="explain-head">
        <span className="badge-external">背景解释 · AI 生成</span>
        {explanation.singleSource && <span className="badge-external">单一来源</span>}
        {explanation.hasConflict && (
          <span className="badge-external">不同媒体报道存在出入</span>
        )}
        {explanation.confidence === "low" && (
          <span className="badge-external">依据有限，仅供参考</span>
        )}
        <span className="explain-meta">
          {explanation.model} · 生成于 {explanation.generatedAt}
        </span>
      </div>
      {explanation.sentences.map((s, i) => (
        <SentenceRow key={s.sentenceId} sentence={s} index={i} />
      ))}
    </div>
  );
}

/** 阶段2.2 客观信号（系统统计层）：与AI解释分层，逐项口径说明，
 *  不合成重要性综合分，信号不替代影响解释。 */
export type ObjectiveSignal = {
  key: string;
  label: string;
  value: string;
  methodology: string;
};

export function SignalBlock({ signals }: { signals?: ObjectiveSignal[] | null }) {
  if (!signals || signals.length === 0) return null;
  return (
    <div className="explain-block" role="note">
      <div className="explain-head">
        <span className="badge-external">客观信号 · 系统统计</span>
        <span className="explain-meta">非AI推断，不代表重要性结论</span>
      </div>
      {signals.map((sig) => (
        <p key={sig.key} className="explain-sentence" title={sig.methodology}>
          {sig.label}：{sig.value}
          <span className="explain-fixed-tag">（{sig.methodology}）</span>
        </p>
      ))}
    </div>
  );
}
