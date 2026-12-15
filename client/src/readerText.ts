// Some cached feeds contain JSON escapes inside already parsed paragraph strings.
// Restrict decoding to Arabic prose. Never decode arbitrary markup or control codes.
export function normalizeReaderText(text: string): string {
  if (!/(?:\\{1,2}u06[\da-f]{2}){3}/i.test(text)) return text;
  return text
    .replace(/\\{1,2}u(06[\da-f]{2}|00ab|00bb|00a0|201[389acd]|2026)/gi,
      (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/<\\{1,2}\/p\s*>/gi, " ")
    .replace(/(?:\\{1,2}[rn])+/g, " ")
    .trim();
}
