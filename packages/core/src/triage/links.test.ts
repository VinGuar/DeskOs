import { describe, expect, it } from "vitest";
import { findLinks, MAX_LINKS, PAGE_MAX, pageOf } from "./links.ts";

describe("pageOf", () => {
  it("one form for every spelling of a page", () => {
    for (const address of [
      "https://example.com/Acme/App/item/12",
      "HTTPS://Example.COM:443/acme/app/item/12/",
      "https://example.com/acme/app/item/12?tab=all#note-3",
      "https://example.com/acme/x/../app/item/12//",
    ]) {
      expect(pageOf(address)).toBe("https://example.com/acme/app/item/12");
    }
    expect(pageOf("https://example.com:8443/a")).toBe("https://example.com:8443/a");
  });

  it("nothing for what is not a page", () => {
    for (const address of [
      "http://example.com/a",
      "https://example.com",
      "https://example.com/?item=12",
      "https://example.com@other.example/a",
      "https://user:pw@example.com/a",
      "https://",
      "javascript:alert(1)",
      "/a/b",
      `https://example.com/${"a".repeat(PAGE_MAX)}`,
      "",
      7,
      undefined,
    ]) {
      expect(pageOf(address)).toBeUndefined();
    }
  });

  it("gives its own answers back unchanged", () => {
    const page = pageOf("https://example.com/A%2Fb/\u00e9 c?d") as string;
    expect(pageOf(page)).toBe(page);
  });
});

describe("findLinks", () => {
  it("whatever stands around an address", () => {
    const page = "https://example.com/item/12";
    for (const text of [
      `Look at ${page}.`,
      `(${page}), please`,
      `<${page}>`,
      `the plan (${page}#note)`,
      `[plan](${page})`,
      `[${page}](${page})`,
      `**${page}**`,
      `"${page}"?`,
      `> ${page}\nYes`,
      `Really ${page}?!`,
    ]) {
      expect(findLinks(text), text).toEqual([page]);
    }
  });

  it("each page once, in the text's order, and only so many", () => {
    const text = "https://b.example/1 https://a.example/2 https://b.example/1#x http://c.example/3";
    expect(findLinks(text)).toEqual(["https://b.example/1", "https://a.example/2"]);
    const many = Array.from({ length: 50 }, (_, i) => `https://a.example/${i}`).join(" ");
    expect(findLinks(many)).toHaveLength(MAX_LINKS);
    expect(findLinks("No address, https:// neither")).toEqual([]);
  });

  it("never half an address", () => {
    expect(findLinks("https://a.example/12", { cut: true })).toEqual([]);
    expect(findLinks("https://a.example/12 and", { cut: true })).toEqual(["https://a.example/12"]);
    expect(findLinks("https://a.example/12... https://a.example/3\u2026")).toEqual([]);
    const long = `${"x".repeat(19_979)} https://a.example/12345`;
    expect(findLinks(long)).toEqual([]);
  });

  it("is quick on text made to be slow", () => {
    const started = performance.now();
    for (const text of ["https://".repeat(9_000), `https://a.example/${"/".repeat(60_000)}`]) {
      findLinks(text);
    }
    findLinks(`https://a.example/a${"!".repeat(60_000)}b`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
