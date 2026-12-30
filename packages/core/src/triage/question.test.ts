import { describe, expect, it } from "vitest";
import { ASK_MAX, findQuestion } from "./question.ts";

describe("findQuestion", () => {
  it.each([
    ["Numbers by Friday?\nThanks", "Numbers by Friday?"],
    [
      "Hi, how are you? Could you send me the signed contract? Thanks.",
      "Could you send me the signed contract?",
    ],
    ['He asked "is it ready?" Then he left.', 'He asked "is it ready?"'],
    ["Is v1.2 on example.com the right one?!", "Is v1.2 on example.com the right one?!"],
    [
      "\u4f1a\u8b70\u306f\u4f55\u6642\u3067\u3059\u304b\uff1f\u3088\u308d\u3057\u304f\u3002",
      "\u4f1a\u8b70\u306f\u4f55\u6642\u3067\u3059\u304b\uff1f",
    ],
    ["Zwei Fragen (ist das fertig?)", "Zwei Fragen (ist das fertig?)"],
  ])("finds it in %j", (text, ask) => {
    expect(findQuestion(text)).toBe(ask);
  });

  it.each([
    ["a statement", "Send it on Monday."],
    ["an address with a query", "See https://example.com/find?q=1 for more."],
    ["an address that ends in one", "See https://example.com/find?"],
    ["only marks", "???"],
    ["a quoted line", "> Can you do it?\nYes."],
    ["code", "```\nready?\n```\ndone"],
    ["a signature", "Bye\n-- \nQuestions? Call us?"],
    ["an earlier message", "Yes.\n\nOn Mon, Dec 28, 2026 at 9:00 AM Sam wrote:\nCan you do it?"],
    [
      "its header over two lines",
      "Yes.\nOn Mon, Dec 28, 2026 Sam <sam@example.com>\nwrote:\nCan you?",
    ],
    ["Outlook's header", "Yes.\n\nFrom: Sam\nSent: Monday\nTo: Me\n\nCan you do it?"],
    ["a forwarded message", "FYI\n---------- Forwarded message ---------\nCan you do it?"],
    ["nothing", ""],
  ])("finds none in %s", (_name, text) => {
    expect(findQuestion(text)).toBeUndefined();
  });

  it("keeps the end of a long one, never half a character", () => {
    const got = findQuestion(`${"\u{1F600}".repeat(300)} is it on?`) ?? "";
    expect(got.length).toBeLessThanOrEqual(ASK_MAX);
    expect(got.startsWith("...")).toBe(true);
    expect(got.endsWith(" is it on?")).toBe(true);
    expect(Buffer.from(got).toString()).toBe(got);
  });

  it("takes time in proportion to the text", () => {
    const started = performance.now();
    for (const piece of ["?", "?)", " ", "on ", "on \n", '."', "a? ", "- ", "from: \n"]) {
      findQuestion(`${piece.repeat(20_000)}x`);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
