import { describe, expect, test } from "bun:test";
import { decodeBuffer, detectCharset } from "./charset";

// 2026-12-11：代理路径强制 UTF-8 是乱码入口，现与直连共用 decodeBuffer。

describe("decodeBuffer charset 解码", () => {
  test("响应头声明 GBK 时按 GBK 解", () => {
    // “中文测试” 的 GBK 字节
    const buf = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
    expect(decodeBuffer(buf, "text/html; charset=gbk")).toBe("中文测试");
  });

  test("无声明但 meta 在 4KB 之后声明 Shift_JIS 也能嗅探（16KB 窗口）", () => {
    const pad = "<!--" + "x".repeat(6000) + "-->";
    const head = Buffer.from(
      `<html><head>${pad}<meta charset="shift_jis"></head><body>`,
      "latin1",
    );
    // “日本語” 的 Shift_JIS 字节
    const body = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
    const buf = Buffer.concat([head, body, Buffer.from("</body></html>")]);
    expect(detectCharset(buf, "text/html")).toBe("shift_jis");
    expect(decodeBuffer(buf, "text/html")).toContain("日本語");
  });

  test("没声明且 UTF-8 解出一堆 � 时试东亚编码择优", () => {
    const buf = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
    expect(decodeBuffer(buf, "text/html")).toBe("中文测试");
  });

  test("正常 UTF-8 不受影响", () => {
    const buf = Buffer.from("正常中文 café", "utf8");
    expect(decodeBuffer(buf, "text/html; charset=utf-8")).toBe("正常中文 café");
  });
});
