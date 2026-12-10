/**
 * SSRF 防护：DNS 层校验（R-20，2026-12-10）。
 *
 * 旧实现只对字面量 IP 做 `net.isIP` 检查，存在以下绕过：
 * 1. 域名未解析：`http://attacker.example/` 若 DNS 指向内网 IP（DNS 重绑定），
 *    直接放行；
 * 2. 非常规 IP 写法：十进制 `http://2130706433/`（= 127.0.0.1）、十六进制
 *    `http://0x7f000001/`、八进制 `http://0177.0.0.1/`、缩写 `http://127.1/`、
 *    `http://0/`（= 0.0.0.0），`net.isIP` 一律返回 0；
 * 3. IPv6 内嵌 IPv4：`::ffff:127.0.0.1`、6to4 `2002:7f00:1::`、Teredo；
 * 4. 代理路径 `fetchTextViaProxy` 内部跟随重定向时不做任何校验。
 *
 * 本模块是唯一事实来源：所有对外抓取（站内阅读直连/代理、RSS 代理重定向）
 * 都必须先过 `validateUrlForFetch`。校验失败一律 fail-closed（拒绝），
 * 绝不因 DNS 查不到就放行。
 *
 * 已知残留风险：校验与建连之间仍有 TOCTOU 窗口（DNS 在校验后、建连前被
 * 改写）。彻底消除需按校验后的 IP 直连 + Host 头/SNI（Bun fetch 不暴露
 * TLS servername 配置），本次不做，见汇报。
 */
import dns from "node:dns/promises";
import net from "node:net";

export class SsrfValidationError extends Error {
  status: number;
  constructor(message: string) {
    super(message);
    this.name = "SsrfValidationError";
    this.status = 400;
  }
}

const DNS_TIMEOUT_MS = 5_000;

/** 明确禁止的主机名（DNS 解析前就拦）。 */
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal"]);

/**
 * 按 inet_aton 语义解析非常规 IP 写法，返回标准点分十进制，或 null（不是数字 IP）。
 * 覆盖：单段十进制/十六进制（2130706433、0x7f000001）、a.b、a.b.c、a.b.c.d 四种
 * 段数；每段可为十进制、0 前缀八进制、0x 前缀十六进制。
 * 歧义写法（如八进制位含 8/9 的 `08.0.0.1`）按“无效数字 IP”处理，调用方直接拦。
 */
export function parseAtonIp(
  host: string,
): { ip: string } | { invalidNumeric: true } | null {
  const h = host.endsWith(".") ? host.slice(0, -1) : host;
  // 只含数字/点/x/X/a-f 才可能是数字 IP；其余一律按普通主机名走 DNS。
  if (!/^[0-9a-fA-FxX.]+$/.test(h)) return null;
  // 含 a-f/x 却不是合法十六进制段，或纯字母主机名（如 "abc"）→ 不是数字 IP。
  if (!/^[0-9.]+$/.test(h) && !/^0[xX][0-9a-fA-F]+$/.test(h) && !/^[0-9a-fA-FxX.]+$/.test(h)) return null;
  const parts = h.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  if (parts.some((p) => p.length === 0)) return null;
  // 每段都必须是纯数字或 0x 十六进制；出现字母但不是 0x 段 → 不是数字 IP
  //（如 "dead.beef" 这类主机名不应误判；但 "0x7f.0.0.1" 是数字 IP）。
  const looksNumeric = parts.every(
    (p) => /^[0-9]+$/.test(p) || /^0[xX][0-9a-fA-F]+$/.test(p),
  );
  if (!looksNumeric) return null;

  const values: number[] = [];
  for (const p of parts) {
    let v: number;
    if (/^0[xX]/.test(p)) {
      v = parseInt(p, 16);
    } else if (p.length > 1 && p.startsWith("0")) {
      // 八进制段：含 8/9 即非法
      if (/[89]/.test(p)) return { invalidNumeric: true };
      v = parseInt(p, 8);
    } else {
      if (!/^[0-9]+$/.test(p)) return { invalidNumeric: true };
      v = parseInt(p, 10);
    }
    if (!Number.isSafeInteger(v) || v < 0) return { invalidNumeric: true };
    values.push(v);
  }
  // inet_aton 段数语义：最后一段覆盖剩余字节
  const maxLast = [0xffffffff, 0xffffff, 0xffff, 0xff][parts.length - 1];
  for (let i = 0; i < values.length - 1; i++) {
    if (values[i] > 0xff) return { invalidNumeric: true };
  }
  if (values[values.length - 1] > maxLast) return { invalidNumeric: true };
  let n = 0;
  if (parts.length === 1) {
    n = values[0];
  } else if (parts.length === 2) {
    n = values[0] * 0x1000000 + values[1];
  } else if (parts.length === 3) {
    n = values[0] * 0x1000000 + values[1] * 0x10000 + values[2];
  } else {
    n = values[0] * 0x1000000 + values[1] * 0x10000 + values[2] * 0x100 + values[3];
  }
  const ip = [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");
  return { ip };
}

/** IPv4 点分地址转 32 位整数。 */
function ipv4ToInt(ip: string): number {
  const [a, b, c, d] = ip.split(".").map(Number);
  return ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
}

/** IPv6 字面量展开为 16 字节数组；非法返回 null。 */
function parseIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  // 区域标识（%eth0）不接受
  if (s.includes("%")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      // 末尾可为内嵌 IPv4（如 ::ffff:127.0.0.1）
      if (g.includes(".")) {
        if (net.isIP(g) !== 4) return null;
        const [a, b, c, d] = g.split(".").map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  let groups: number[];
  if (halves.length === 2) {
    const left = parseGroups(halves[0]);
    const right = parseGroups(halves[1]);
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const g = parseGroups(s);
    if (g === null || g.length !== 8) return null;
    groups = g;
  }
  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  return bytes;
}

/** IPv4 内网/保留段（含测试网、CGNAT、组播、保留段）。 */
function isPrivateOrReservedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  const inRange = (base: string, bits: number) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  };
  return (
    inRange("0.0.0.0", 8) || // 0.0.0.0/8（含 0.0.0.0）
    inRange("10.0.0.0", 8) ||
    inRange("100.64.0.0", 10) || // CGNAT 共享地址段
    inRange("127.0.0.0", 8) ||
    inRange("169.254.0.0", 16) || // 链路本地（含云元数据 169.254.169.254）
    inRange("172.16.0.0", 12) ||
    inRange("192.0.0.0", 24) ||
    inRange("192.0.2.0", 24) || // TEST-NET-1
    inRange("192.88.99.0", 24) || // 6to4 中继（已废弃）
    inRange("192.168.0.0", 16) ||
    inRange("198.18.0.0", 15) || // 基准测试
    inRange("198.51.100.0", 24) || // TEST-NET-2
    inRange("203.0.113.0", 24) || // TEST-NET-3
    inRange("224.0.0.0", 4) || // 组播
    inRange("240.0.0.0", 4) || // 保留（含 255.255.255.255）
    ip === "255.255.255.255"
  );
}

/**
 * 判断一个 IP 字面量（v4 / v6 / 数字 IP 已归一化）是否内网/保留。
 * IPv6 内嵌 IPv4 的过渡地址（::ffff:a.b.c.d、6to4、Teredo）取内嵌 v4 再判；
 * 无法解析的过渡前缀直接拦（fail-closed）。
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIP(ip) === 4) return isPrivateOrReservedIpv4(ip);
  if (net.isIP(ip) === 6) {
    const bytes = parseIpv6(ip);
    if (bytes === null) return true; // 解析不出的字面量直接拦
    const [b0, b1, b2, b3] = bytes;
    // ::1 / ::
    if (bytes.every((b) => b === 0)) return true;
    if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true;
    // IPv4-mapped ::ffff:a.b.c.d
    if (
      bytes.slice(0, 10).every((b) => b === 0) &&
      bytes[10] === 0xff &&
      bytes[11] === 0xff
    ) {
      return isPrivateOrReservedIpv4(bytes.slice(12).join("."));
    }
    // 6to4 2002::/16：内嵌 v4 在第 3-6 字节
    if (b0 === 0x20 && b1 === 0x02) {
      return isPrivateOrReservedIpv4(bytes.slice(2, 6).join("."));
    }
    // Teredo 2001::/32：内嵌 v4 在末 4 字节，需按位取反
    if (b0 === 0x20 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) {
      return isPrivateOrReservedIpv4(
        bytes.slice(12).map((b) => b ^ 0xff).join("."),
      );
    }
    // NAT64 well-known 64:ff9b::/96 与本地用 64:ff9b:1::/48：内嵌 v4 在末 4 字节
    if (
      (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b) ||
      (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b)
    ) {
      return isPrivateOrReservedIpv4(bytes.slice(12).join("."));
    }
    if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b) {
      return isPrivateOrReservedIpv4(bytes.slice(12).join("."));
    }
    // fc00::/7 唯一本地、fe80::/10 链路本地、ff00::/8 组播、
    // 100::/64 丢弃、2001:db8::/32 文档、2001:2::/48 基准、2001:10::/28 ORCHID
    const first = b0;
    if (first === 0xfc || first === 0xfd) return true;
    if (first === 0xfe && (b1 & 0xc0) === 0x80) return true;
    if (first === 0xff) return true;
    if (b0 === 0x01 && b1 === 0x00) return true; // 100::/64
    if (b0 === 0x20 && b1 === 0x01 && b2 === 0x0d && b3 === 0xb8) return true; // 文档
    if (b0 === 0x20 && b1 === 0x01 && b2 === 0x00 && b3 === 0x02) return true; // 基准
    if (b0 === 0x20 && b1 === 0x01 && (b2 & 0xf0) === 0x00 && b2 === 0x00 && (b3 & 0xf0) === 0x10)
      return true; // 2001:10::/28 近似
    return false;
  }
  // 非字面量：先按数字 IP 归一化
  const parsed = parseAtonIp(ip);
  if (parsed && "ip" in parsed) return isPrivateOrReservedIpv4(parsed.ip);
  if (parsed && "invalidNumeric" in parsed) return true;
  return false;
}

/**
 * 解析主机名并校验全部解析结果（防 DNS 重绑定：返回的所有地址都必须公网）。
 * 字面量 IP（含数字写法）不走 DNS，直接校验；主机名走 dns.lookup；
 * 查不到 / 超时 / 任一地址内网 → 抛错（fail-closed）。
 */
export async function resolveAndValidateHost(hostname: string): Promise<string[]> {
  const host = hostname.toLowerCase();
  const bare = host.endsWith(".") ? host.slice(0, -1) : host;
  if (BLOCKED_HOSTS.has(bare)) {
    throw new SsrfValidationError(`不允许访问内网地址（${hostname}）`);
  }
  if (BLOCKED_HOST_SUFFIXES.some((s) => bare.endsWith(s))) {
    throw new SsrfValidationError(`不允许访问内网地址（${hostname}）`);
  }
  // 字面量 IP（含十进制/十六进制/八进制/缩写写法）
  const numeric = parseAtonIp(bare);
  if (numeric && "invalidNumeric" in numeric) {
    throw new SsrfValidationError(`不允许访问内网地址（非常规 IP 写法：${hostname}）`);
  }
  if (numeric && "ip" in numeric) {
    if (isPrivateOrReservedIpv4(numeric.ip)) {
      throw new SsrfValidationError(`不允许访问内网地址（${hostname} → ${numeric.ip}）`);
    }
    return [numeric.ip];
  }
  if (net.isIP(bare)) {
    if (isPrivateOrReservedIp(bare)) {
      throw new SsrfValidationError(`不允许访问内网地址（${hostname}）`);
    }
    return [bare];
  }
  // 域名：DNS 解析，全部结果逐一校验
  let addresses: { address: string }[];
  try {
    const lookup = dns.lookup(bare, { all: true, verbatim: true });
    const timer = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("DNS 解析超时")), DNS_TIMEOUT_MS),
    );
    addresses = await Promise.race([lookup, timer]);
  } catch (err) {
    throw new SsrfValidationError(
      `域名解析失败或超时（${hostname}）：${(err as Error).message}，已拒绝访问`,
    );
  }
  if (addresses.length === 0) {
    throw new SsrfValidationError(`域名无解析结果（${hostname}），已拒绝访问`);
  }
  for (const a of addresses) {
    if (isPrivateOrReservedIp(a.address)) {
      throw new SsrfValidationError(
        `域名解析到内网/保留地址（${hostname} → ${a.address}），已拒绝访问`,
      );
    }
  }
  return addresses.map((a) => a.address);
}

/**
 * 校验一个待抓 URL：语法（http/https、标准端口）+ 主机名 DNS 层校验。
 * 每次调用都重新解析（重定向每跳都调一次，防 DNS 重绑定）。
 * 返回解析后的 URL 对象。
 */
export async function validateUrlForFetch(raw: string | null): Promise<URL> {
  if (!raw || !raw.trim()) {
    throw new SsrfValidationError("缺少 url 参数");
  }
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new SsrfValidationError("url 不是合法地址");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new SsrfValidationError("只支持 http/https 链接");
  }
  if (u.port !== "" && u.port !== "80" && u.port !== "443") {
    throw new SsrfValidationError("不允许非标准端口");
  }
  await resolveAndValidateHost(u.hostname);
  return u;
}
