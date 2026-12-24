import { useEffect, useMemo, useState } from "react";
import type { XMedia } from "./types";

type Props = {
  media?: XMedia[] | null;
  variant?: "feed" | "detail" | "quote";
  postUrl?: string;
};

function isHttps(url: unknown): url is string {
  return typeof url === "string" && /^https:\/\//i.test(url);
}

function looksPlayable(url: string): boolean {
  return /\.mp4(?:\?|$)/i.test(url) || /video\.twimg\.com/i.test(url);
}

function MediaImage({ src, alt, variant }: { src: string; alt: string; variant: "feed" | "detail" | "quote" }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (failed) return <span className="x-media-fallback">图片暂不可用</span>;
  return (
    <img
      src={src}
      alt={alt}
      loading={variant === "detail" ? "eager" : "lazy"}
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function MediaVideo({ src, poster, label, type, postUrl }: { src: string; poster: string | null; label: string; type: XMedia["type"]; postUrl?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (failed) {
    return (
      <div className="x-media-fallback x-media-video-fallback" role="status">
        <span>视频暂不可用</span>
        {postUrl && (
          <a href={postUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>打开原帖 ↗</a>
        )}
      </div>
    );
  }
  return (
    <video
      src={src}
      poster={poster ?? undefined}
      controls
      playsInline
      preload="metadata"
      autoPlay={type === "gif"}
      loop={type === "gif"}
      muted={type === "gif"}
      aria-label={label}
      onError={() => setFailed(true)}
    />
  );
}

/** 媒体展示：单图保持原始比例居中；多图使用整齐网格；视频默认不自动播放。 */
export default function XMediaGrid({ media, variant = "feed", postUrl }: Props) {
  const valid = useMemo(() => {
    if (!Array.isArray(media)) return [];
    const limit = variant === "quote" ? 1 : 4;
    return media.filter((m) => m && isHttps(m.url) && (m.type === "photo" || m.type === "video" || m.type === "gif")).slice(0, limit);
  }, [media, variant]);

  if (valid.length === 0) return null;
  const single = valid.length === 1;
  const singleNatural = single && valid[0]!.type === "photo" && !(variant === "detail" && looksPlayable(valid[0]!.url));

  return (
    <div
      className={`x-media-grid x-media-${variant}${single ? " is-single" : " is-grid"}${singleNatural ? " is-single-photo" : ""}`}
      data-count={valid.length}
      data-media-count={valid.length}
      data-media-kind={single ? valid[0]!.type : "mixed"}
    >
      {valid.map((m, index) => {
        const poster = isHttps(m.previewUrl) ? m.previewUrl : m.type === "photo" ? m.url : null;
        const playable = m.type !== "photo" && looksPlayable(m.url);
        const label = m.altText?.trim() || (m.type === "video" ? "原帖视频" : m.type === "gif" ? "原帖动图" : `原帖图片 ${index + 1}`);
        if (variant === "detail" && playable) {
          return (
            <div key={`${m.type}-${m.url}-${index}`} className="x-media-tile x-media-tile-video" data-media-type={m.type}>
              <MediaVideo src={m.url} poster={poster} label={label} type={m.type} postUrl={postUrl} />
            </div>
          );
        }
        if (poster) {
          return (
            <div key={`${m.type}-${m.url}-${index}`} className={`x-media-tile${m.type === "photo" && singleNatural ? " is-natural" : ""}`} data-media-type={m.type}>
              <MediaImage src={poster} alt={label} variant={variant} />
              {m.type !== "photo" && (
                <span className="x-media-play" aria-label={m.type === "gif" ? "动图" : "视频"}>
                  <span className="x-media-play-icon" aria-hidden="true">▶</span>
                  <span>{m.type === "gif" ? "GIF" : "视频"}</span>
                </span>
              )}
            </div>
          );
        }
        return (
          <div key={`${m.type}-${m.url}-${index}`} className="x-media-tile x-media-tile-empty" data-media-type={m.type}>
            <span className="x-media-fallback">
              {m.type === "photo" ? "图片暂不可用" : "请到 X 查看视频"}
              {variant === "detail" && postUrl && (
                <a href={postUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>打开原帖 ↗</a>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}