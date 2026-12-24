// Only the public X image CDN is accepted. Never proxy arbitrary upstream URLs.
export function normalizeXAvatar(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1024) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.hostname !== "pbs.twimg.com" || url.port ||
        url.username || url.password || url.search || url.hash) return null;
    if (!/^\/(?:profile_images\/\d+|sticky\/default_profile_images)\/[A-Za-z0-9_\-]+\.(?:jpe?g|png|gif|webp)$/i.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}
