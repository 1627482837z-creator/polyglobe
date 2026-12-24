import { useEffect, useState } from "react";
import { initialFor } from "./xModel";

type Props = {
  handle: string;
  name?: string | null;
  url?: string | null;
  size?: "sm" | "md" | "lg";
};

/** 圆形真实头像；无 URL 或加载失败时仅回落到用户名首字母，绝不生成虚构头像。 */
export default function XAvatar({ handle, name, url, size = "md" }: Props) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  const src = url?.trim() || "";
  const showImage = Boolean(src) && !failed;
  return (
    <span
      className={`x-avatar x-avatar-${size}${showImage ? " has-image" : " is-fallback"}`}
      aria-hidden="true"
      data-avatar-state={showImage ? "image" : "fallback"}
    >
      {showImage ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="x-avatar-initial">{initialFor(name, handle)}</span>
      )}
    </span>
  );
}