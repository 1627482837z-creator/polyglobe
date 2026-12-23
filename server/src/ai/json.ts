/**
 * 模型输出 JSON 提取与容错（结构借鉴 AIHOT llm.ts 的 extractJson，MIT）。
 * 模型偶尔在字符串里输出裸换行/制表符（多行摘要），只对字符串内部的控制字符转义。
 */

export class ModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelOutputError";
  }
}

/** 只转义 JSON 字符串内部的控制字符（\n \r \t 及其他 < 0x20 的字符）。 */
export function escapeControlCharsInStrings(json: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of json) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (ch < " ") {
        out +=
          ch === "\n"
            ? "\\n"
            : ch === "\r"
              ? "\\r"
              : ch === "\t"
                ? "\\t"
                : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

/** 从模型输出中提取首个 JSON 对象（剥 ```json 围栏、取首 { 到末 }、控制字符容错）。 */
export function extractJson(text: string): unknown {
  let t = (text ?? "").trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new ModelOutputError("模型输出中没有 JSON 对象");
  }
  const body = t.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch {
    return JSON.parse(escapeControlCharsInStrings(body));
  }
}