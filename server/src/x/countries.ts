/**
 * X 实时动态 · 规则版国家识别（仅依据帖文正文）。
 *
 * 重要约束：事件发生地只从 text 识别；绝不使用 author.location 之类的作者所在地。
 * 这里是有意保守的小型词表，用于“地球联动”的可靠展示；不是生产级地理编码。
 */

export interface XCountry {
  code: string;
  name: string;
  nameEn: string;
  aliases: string[];
}

const COUNTRIES: XCountry[] = [
  { code: "IRN", name: "伊朗", nameEn: "Iran", aliases: ["iranian"] },
  { code: "CHN", name: "中国", nameEn: "China", aliases: ["chinese", "beijing"] },
  { code: "IND", name: "印度", nameEn: "India", aliases: ["indian", "delhi"] },
  { code: "RUS", name: "俄罗斯", nameEn: "Russia", aliases: ["russian", "moscow", "kremlin"] },
  { code: "AFG", name: "阿富汗", nameEn: "Afghanistan", aliases: ["afghan", "kabul"] },
  { code: "PAK", name: "巴基斯坦", nameEn: "Pakistan", aliases: ["pakistani", "islamabad"] },
  { code: "GBR", name: "英国", nameEn: "United Kingdom", aliases: ["uk", "britain", "british", "london"] },
  { code: "ISR", name: "以色列", nameEn: "Israel", aliases: ["israeli", "tel aviv", "jerusalem"] },
  { code: "SDN", name: "苏丹", nameEn: "Sudan", aliases: ["sudanese", "khartoum"] },
  { code: "LBN", name: "黎巴嫩", nameEn: "Lebanon", aliases: ["lebanese", "beirut"] },
  { code: "MEX", name: "墨西哥", nameEn: "Mexico", aliases: ["mexican"] },
  { code: "SSD", name: "南苏丹", nameEn: "South Sudan", aliases: ["south sudanese", "juba"] },
  { code: "HKG", name: "中国香港", nameEn: "Hong Kong", aliases: [] },
  { code: "BRA", name: "巴西", nameEn: "Brazil", aliases: ["brazilian", "brasil"] },
  { code: "KEN", name: "肯尼亚", nameEn: "Kenya", aliases: ["kenyan", "nairobi"] },
  { code: "USA", name: "美国", nameEn: "United States", aliases: ["u.s.", "u.s.a.", "usa", "american", "washington", "white house"] },
  { code: "UKR", name: "乌克兰", nameEn: "Ukraine", aliases: ["ukrainian", "kyiv", "kiev"] },
  { code: "FRA", name: "法国", nameEn: "France", aliases: ["french", "paris"] },
  { code: "DEU", name: "德国", nameEn: "Germany", aliases: ["german", "berlin"] },
  { code: "JPN", name: "日本", nameEn: "Japan", aliases: ["japanese", "tokyo"] },
  { code: "KOR", name: "韩国", nameEn: "South Korea", aliases: ["korean", "seoul"] },
  { code: "PRK", name: "朝鲜", nameEn: "North Korea", aliases: ["pyongyang"] },
  { code: "TWN", name: "中国台湾", nameEn: "Taiwan", aliases: ["taiwanese", "taipei"] },
  { code: "PSE", name: "巴勒斯坦", nameEn: "Palestine", aliases: ["gaza", "west bank", "palestinian"] },
  { code: "SAU", name: "沙特阿拉伯", nameEn: "Saudi Arabia", aliases: ["saudi", "riyadh"] },
  { code: "ARE", name: "阿联酋", nameEn: "United Arab Emirates", aliases: ["uae", "dubai", "abu dhabi"] },
  { code: "SGP", name: "新加坡", nameEn: "Singapore", aliases: [] },
  { code: "AUS", name: "澳大利亚", nameEn: "Australia", aliases: ["australian", "sydney", "canberra"] },
  { code: "CAN", name: "加拿大", nameEn: "Canada", aliases: ["canadian", "ottawa"] },
  { code: "ZAF", name: "南非", nameEn: "South Africa", aliases: ["south african", "johannesburg", "cape town"] },
  { code: "NGA", name: "尼日利亚", nameEn: "Nigeria", aliases: ["nigerian", "lagos", "abuja"] },
  { code: "EGY", name: "埃及", nameEn: "Egypt", aliases: ["egyptian", "cairo"] },
  { code: "SYR", name: "叙利亚", nameEn: "Syria", aliases: ["syrian", "damascus"] },
  { code: "YEM", name: "也门", nameEn: "Yemen", aliases: ["yemeni", "sanaa"] },
  { code: "BGD", name: "孟加拉国", nameEn: "Bangladesh", aliases: ["bangladeshi", "dhaka"] },
  { code: "IDN", name: "印度尼西亚", nameEn: "Indonesia", aliases: ["indonesian", "jakarta"] },
  { code: "PHL", name: "菲律宾", nameEn: "Philippines", aliases: ["filipino", "manila"] },
  { code: "VNM", name: "越南", nameEn: "Vietnam", aliases: ["vietnamese", "hanoi"] },
  { code: "THA", name: "泰国", nameEn: "Thailand", aliases: ["thai", "bangkok"] },
  { code: "MYS", name: "马来西亚", nameEn: "Malaysia", aliases: ["malaysian", "kuala lumpur"] },
  { code: "TUR", name: "土耳其", nameEn: "Turkiye", aliases: ["türkiye", "turkish", "ankara", "istanbul"] },
  { code: "ARG", name: "阿根廷", nameEn: "Argentina", aliases: ["argentinian", "buenos aires"] },
  { code: "CHL", name: "智利", nameEn: "Chile", aliases: ["chilean", "santiago"] },
  { code: "COL", name: "哥伦比亚", nameEn: "Colombia", aliases: ["colombian", "bogota"] },
  { code: "VEN", name: "委内瑞拉", nameEn: "Venezuela", aliases: ["venezuelan", "caracas"] },
  { code: "ETH", name: "埃塞俄比亚", nameEn: "Ethiopia", aliases: ["ethiopian", "addis ababa"] },
  { code: "SOM", name: "索马里", nameEn: "Somalia", aliases: ["somali", "mogadishu"] },
  { code: "ITA", name: "意大利", nameEn: "Italy", aliases: ["italian", "rome"] },
  { code: "ESP", name: "西班牙", nameEn: "Spain", aliases: ["spanish", "madrid"] },
  { code: "NLD", name: "荷兰", nameEn: "Netherlands", aliases: ["dutch", "amsterdam"] },
  { code: "POL", name: "波兰", nameEn: "Poland", aliases: ["polish", "warsaw"] },
  { code: "SWE", name: "瑞典", nameEn: "Sweden", aliases: ["swedish", "stockholm"] },
  { code: "NOR", name: "挪威", nameEn: "Norway", aliases: ["norwegian", "oslo"] },
  { code: "CHE", name: "瑞士", nameEn: "Switzerland", aliases: ["swiss", "geneva", "zurich"] },
  { code: "GRC", name: "希腊", nameEn: "Greece", aliases: ["greek", "athens"] },
  { code: "NZL", name: "新西兰", nameEn: "New Zealand", aliases: ["wellington", "auckland"] },
];

const BY_CODE = new Map(COUNTRIES.map((c) => [c.code, c]));

interface TermEntry {
  term: string;
  codes: string[];
  isChinese: boolean;
}

const TERM_INDEX: TermEntry[] = (() => {
  const map = new Map<string, Set<string>>();
  const add = (term: string, code: string) => {
    const t = term.trim().toLowerCase();
    if (!t) return;
    const set = map.get(t) ?? new Set<string>();
    set.add(code);
    map.set(t, set);
  };
  for (const c of COUNTRIES) {
    add(c.name, c.code);
    // 英文正式国名 + 别称；含义过宽的单词（如 Turkey/Georgia/Jordan/Chad）不入英文词表
    const ambiguous = new Set(["turkey", "georgia", "jordan", "chad"]);
    if (!ambiguous.has(c.nameEn.toLowerCase())) add(c.nameEn, c.code);
    for (const a of c.aliases) {
      // 城市名只在正文中作为明确地名使用；为避免把普通词当国家，过滤过短别名
      if (a.length >= 3) add(a, c.code);
    }
  }
  return [...map.entries()].map(([term, codes]) => ({
    term,
    codes: [...codes],
    isChinese: /^[\u4e00-\u9fff]/.test(term),
  }));
})();

export interface DetectedCountry {
  codes: string[];
  confidence: "single" | "multiple" | "none";
  method: "text_mention";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 只接收正文；不接收 authorLocation */
export function detectCountriesInText(text: string): DetectedCountry {
  const input = typeof text === "string" ? text : "";
  if (!input.trim()) return { codes: [], confidence: "none", method: "text_mention" };
  const lower = input.toLowerCase();
  const hits = new Map<string, number>();
  for (const entry of TERM_INDEX) {
    let count = 0;
    if (entry.isChinese) {
      let from = 0;
      while (true) {
        const at = input.indexOf(entry.term, from);
        if (at < 0) break;
        count++;
        from = at + entry.term.length;
      }
    } else {
      const re = new RegExp(`(?<![a-z])${escapeRegExp(entry.term)}(?![a-z])`, "gi");
      const m = lower.match(re);
      count = m ? m.length : 0;
    }
    if (count > 0) {
      for (const code of entry.codes) hits.set(code, Math.max(hits.get(code) ?? 0, count));
    }
  }
  // 大写 US 是常见国家缩写；避免把英文代词 "us" 误判成美国
  if (/\bUS\b/.test(input) || /\bU\.S\.(?!\w)/.test(input)) {
    hits.set("USA", Math.max(hits.get("USA") ?? 0, 1));
  }
  const codes = [...hits.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([code]) => code);
  return { codes, confidence: codes.length === 0 ? "none" : codes.length === 1 ? "single" : "multiple", method: "text_mention" };
}

export function countryName(code: string): string {
  return BY_CODE.get(code)?.name ?? code;
}

export function countryNames(codes: string[]): string[] {
  return codes.map(countryName);
}