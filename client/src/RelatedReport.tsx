import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { translateArticle, type RelatedReading } from "./api";
import { ReaderBody } from "./ReaderBody";

/** Keep both the attribution and the translation request separate from
 * the original story. Mount a fresh instance per URL and target language. */
export function RelatedReport({ report, targetLang, sourceLang }: {
  report: RelatedReading; targetLang: string; sourceLang: string;
}) {
  const { article, source, basis } = report;
  const [showTranslation, setShowTranslation] = useState(false);
  const translation = useMutation({
    mutationFn: () => translateArticle(article.finalUrl, article.paragraphs, targetLang, sourceLang),
    retry: false,
    onSuccess: result => setShowTranslation(result.ok),
  });
  const translated = translation.data?.ok ? translation.data.translated : null;
  const warning = translation.error?.message || (translation.data && !translation.data.ok
    ? translation.data.warning || "翻译暂不可用，以下为原文。" : "");
  return (
    <section className="related-report" aria-label="其他来源的相关报道">
      <div className="related-source">
        <span className="badge-pending">{basis === "event" ? "同题报道" : "相关报道"}</span>
        <bdi>{source}</bdi>
        <a target="_blank" rel="noreferrer" href={article.finalUrl}>查看该来源</a>
      </div>
      <h3 dir="auto">{article.title}</h3>
      <div className="related-controls">
        {targetLang !== "orig" && (
          <button type="button" className="btn small" disabled={translation.isPending}
            onClick={() => translated ? setShowTranslation(v => !v) : translation.mutate()}>
            {translation.isPending ? "翻译中…" : showTranslation ? "显示报道原文" : "翻译这篇报道"}
          </button>
        )}
        <span>{article.summaryKind === "rss-body" ? "媒体 RSS 正文" :
          article.summaryOnly ? "媒体 RSS 摘要" : "已提取正文"} · {new URL(article.finalUrl).hostname}</span>
      </div>
      {warning && <p role="status" className="notice">{warning}</p>}
      <ReaderBody paragraphs={showTranslation && translated ? translated : article.paragraphs} />
    </section>
  );
}
