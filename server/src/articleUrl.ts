// 文章 URL 同一性（2026-12-19 阅读钉住）：快照条目 url 与抓取 finalUrl
// 常差 www 前缀/协议（如 bbc.com vs www.bbc.com），按字符串相等判成员
// 会把正在读的文章误判下线。规范化：去 www.、小写域名、去尾斜杠，
// 比较域名+路径+查询；解析失败回退字符串相等。不放宽到不同文章。
export function sameArticleUrl(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const norm = (u: string) => {
      const url = new URL(u);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      return `${host}${path}${url.search}`;
    };
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}
