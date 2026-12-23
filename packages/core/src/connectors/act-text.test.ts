import { describe, expect, it } from "vitest";
import { checkActText, HIDDEN_CHARACTERS } from "./act-text.ts";

const ok = (text: string) => expect(() => checkActText("reply", text, 1000)).not.toThrow();
const refused = (text: string) =>
  expect(() => checkActText("reply", text, 1000), JSON.stringify(text)).toThrow(/hidden/);

describe("checkActText", () => {
  it("takes text a reader sees as it is, emoji included", () => {
    ok("Thanks!\n\tSee you at 10.");
    ok("café, שלום, مرحبا, 你好");
    // A family, a woman technologist, a red heart, a keycap, a skin tone.
    ok("\u{1f468}‍\u{1f469}‍\u{1f467} \u{1f469}\u{1f3fd}‍\u{1f4bb} ❤️ 1️⃣");
    ok("\u{1f44d}\u{1f3fb}");
  });

  it("refuses characters nobody sees, or that reorder the others", () => {
    for (const c of [
      "\u0000",
      "\u0007",
      "\u007f",
      "‮", // right-to-left override
      "⁦", // isolate
      "​", // zero width space
      "‌", // zero width non-joiner
      "‎", // left-to-right mark
      "‏", // right-to-left mark
      "؜", // Arabic letter mark
      "⁠", // word joiner
      "⁣", // invisible separator
      "﻿", // byte order mark
      "­", // soft hyphen
      " ", // line separator
      " ", // paragraph separator
      "\u{e0041}", // tag
      "︁", // variation selector 2
      "\u{e0100}", // variation selector 17
      "\ud800", // half of a character
    ]) {
      refused(`pay 10${c}0 now`);
    }
  });

  it("refuses joiners and emoji selectors that join or select nothing", () => {
    refused("a‍b");
    refused("\u{1f468}‍");
    refused("a️");
    refused("❤️️");
  });

  it("refuses text longer than the connector takes", () => {
    expect(() => checkActText("reply", "a".repeat(11), 10)).toThrow(/longer than 10/);
  });

  it("can strip them too", () => {
    const strip = (t: string) => t.replace(new RegExp(HIDDEN_CHARACTERS, "gu"), "");
    expect(strip("a​b‮c❤️")).toBe("abc❤️");
  });
});
