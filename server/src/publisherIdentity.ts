import { normalizeUrl } from "./rss";

// Only these exact RSS identities may use local-language mastheads. No general
// transliteration, substring matching, or expansion of domain alias groups.
const editions = [
  { source: "Tuổi Trẻ", host: "tuoitre.vn", site: "TUOI TRE ONLINE" },
  { source: "Tengrinews", host: "en.tengrinews.kz", site: "Главные новости Казахстана - Tengrinews.kz", name: "TengriNews" },
  { source: "Express Tribune", host: "tribune.com.pk", site: "The Express Tribune" },
  { source: "Yonhap", host: "www.yna.co.kr", site: "연합뉴스" },
  { source: "Hankyoreh", host: "www.hani.co.kr", site: "한겨레" },
];

type NodeData = Record<string, unknown>;
const object = (v: unknown): v is NodeData => !!v && typeof v === "object" && !Array.isArray(v);

export const EDITION_PROOF = "rss-canonical-og-newsarticle-v1";
export function currentEditionProof(source: string, site: string, proof: unknown) {
  const rule = editions.find(e => e.source === source);
  return !rule || (proof === EDITION_PROOF && site === rule.site);
}

// undefined leaves other outlets on their existing policy.
export function editionIdentity(doc: Document, source: string, claim: string, key: string,
    landing: string, finalUrl: string, canonical?: string): boolean | undefined {
  const rule = editions.find(e => e.source === source);
  if (!rule) {
    if (editions.some(e => e.host === new URL(landing).hostname)) return false;
    return;
  }
  try {
    const origin = "https://" + rule.host;
    const onSite = (s: string) => {
      const u = new URL(s);
      return u.origin === origin && !u.username && !u.password;
    };
    const articleUrl = (s: unknown) => typeof s === "string" && onSite(s) && normalizeUrl(s) === key;
    if ((claim && !onSite(claim)) || !articleUrl(landing) || !articleUrl(finalUrl) ||
        (canonical !== undefined && !articleUrl(canonical))) return false;
    const one = (selector: string, field: string) => {
      const nodes = doc.querySelectorAll(selector);
      return nodes.length === 1 && doc.head.contains(nodes[0]) ? nodes[0].getAttribute(field)?.trim() : null;
    };
    if (one('meta[property="og:site_name" i]', "content") !== rule.site ||
        !articleUrl(one('meta[property="og:url" i]', "content")) ||
        !articleUrl(one('link[rel~="canonical" i]', "href"))) return false;

    const nodes: NodeData[] = [];
    for (const script of doc.querySelectorAll('script[type="application/ld+json" i]')) {
      const data: unknown = JSON.parse(script.textContent ?? "");
      for (const entry of Array.isArray(data) ? data : [data]) {
        if (!object(entry)) return false;
        nodes.push(entry);
        if ("@graph" in entry) {
          const graph = entry["@graph"];
          if (!Array.isArray(graph) || !graph.every(object)) return false;
          for (const node of graph) nodes.push(node);
        }
      }
    }
    const articles = nodes.filter(n => n["@type"] === "NewsArticle" || n["@type"] === "Article");
    if (articles.length !== 1 || articles[0]["@type"] !== "NewsArticle") return false;
    const story = articles[0], page = story.mainEntityOfPage;
    if (!articleUrl(object(page) ? page["@id"] : page) ||
        ("url" in story && !articleUrl(story.url)) || ("@id" in story && !articleUrl(story["@id"]))) return false;

    let org = story.publisher;
    if (!object(org)) return false;
    if (rule.name) {
      // Tengrinews uses a JSON-LD graph. Resolve only its local reference.
      const id = origin + "/#organization";
      const matches = nodes.filter(node => node["@id"] === id);
      if (org["@id"] !== id || Object.keys(org).length !== 1 || matches.length !== 1) return false;
      org = matches[0];
    }
    return object(org) && (org["@type"] === "Organization" || org["@type"] === "NewsMediaOrganization") &&
      org.name === (rule.name ?? rule.site) &&
      [org.url, org["@id"]].every(v => v === undefined || (typeof v === "string" && onSite(v)));
  } catch {
    return false;
  }
}
