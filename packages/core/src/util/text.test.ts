import { describe, expect, it } from "vitest";
import { cutText, oneLine, shortLine, tidyText, visibleText } from "./text.ts";

const char = String.fromCodePoint;

describe("text from outside", () => {
  it("drops control and invisible characters, but keeps line breaks and tabs", () => {
    const text = `a${char(0x200b)}b${char(0x202e)}c${char(0xe0041)}d${char(7)}\te\r\nf\rg`;
    expect(visibleText(text)).toBe("abcd\te\nf\ng");
  });

  it("makes one line, of a sensible length", () => {
    expect(oneLine("  a \n\t b  ")).toBe("a b");
    expect(shortLine("x".repeat(5000))).toHaveLength(1000);
  });

  it("cuts without leaving half a character", () => {
    expect(cutText("abc", 3)).toBe("abc");
    expect(cutText(`ab${char(0x1f600)}`, 3)).toBe("ab");
  });

  it("takes out trailing spaces and runs of empty lines", () => {
    expect(tidyText("\n\na  \n\n\n\n  b\n")).toBe("a\n\n  b");
  });
});
