import { describe, expect, it } from "vitest";
import { ExtensionRegistry } from "../packs/extension-points.ts";
import {
  type ChatContextSource,
  type ContextItem,
  chatContextSourcePoint,
  citedRefs,
  queryTerms,
  selectContext,
  termOverlap,
} from "./context.ts";

const item = (id: string, score: number, text = "x", extra: Partial<ContextItem> = {}) => ({
  source: "Test",
  item: { kind: "note", id, title: id, text, relevance: "match", score, ...extra } as ContextItem,
});

describe("queryTerms", () => {
  it("drops stop words and short words, folds case and accents, keeps order, no repeats", () => {
    expect(queryTerms("What did Sam want from me about the Résumé review?")).toEqual([
      "sam",
      "resume",
      "review",
    ]);
    expect(queryTerms("Billing billing BILLING")).toEqual(["billing"]);
    expect(queryTerms("a I x")).toEqual([]);
  });

  it("joins several texts (a follow-up and its previous question)", () => {
    expect(queryTerms("and the deadline?", "the Falcon launch")).toEqual([
      "deadline",
      "falcon",
      "launch",
    ]);
  });

  it("keeps words in any script and caps the count", () => {
    expect(queryTerms("Rechnung für März")).toEqual(["rechnung", "fur", "marz"]);
    expect(queryTerms("会議 予定")).toEqual(["会議", "予定"]);
    const many = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    expect(queryTerms(many)).toHaveLength(24);
  });
});

describe("termOverlap", () => {
  it("is the share of terms found, case and accent insensitive", () => {
    expect(termOverlap(["falcon", "launch"], "The FALCON plan")).toBe(0.5);
    expect(termOverlap(["resume"], "Résumé")).toBe(1);
    expect(termOverlap([], "anything")).toBe(0);
  });
});

describe("selectContext", () => {
  it("takes the highest scores first and numbers refs in that order", () => {
    const got = selectContext([item("low", 0.2), item("high", 0.9), item("mid", 0.6)]);
    expect(got.map((g) => [g.ref, g.id])).toEqual([
      ["S1", "high"],
      ["S2", "mid"],
      ["S3", "low"],
    ]);
    expect(got[0]?.source).toBe("Test");
  });

  it("keeps source order for ties and counts an item once", () => {
    const got = selectContext([item("a", 0.5), item("b", 0.5), item("a", 0.9)]);
    expect(got.map((g) => g.id)).toEqual(["a", "b"]);
    expect(got[0]?.score).toBe(0.9);
  });

  it("cuts long text, skips what does not fit, and fills with smaller items", () => {
    const budget = { totalChars: 100, itemChars: 50, maxItems: 10 };
    const got = selectContext(
      [
        item("long", 0.9, "y".repeat(500)),
        item("big", 0.8, "z".repeat(48)),
        item("small", 0.1, "s"),
      ],
      budget,
    );
    expect(got.map((g) => g.id)).toEqual(["long", "small"]);
    expect(got[0]?.cut).toBe(true);
    expect(got[0]?.text).toBe(`${"y".repeat(50)}\n[cut]`);
    expect(got[1]?.cut).toBe(false);
  });

  it("stops at maxItems", () => {
    const many = Array.from({ length: 10 }, (_, i) => item(`n${i}`, 1 - i / 10));
    expect(selectContext(many, { totalChars: 10_000, itemChars: 100, maxItems: 3 })).toHaveLength(
      3,
    );
  });

  it("returns nothing for nothing", () => {
    expect(selectContext([])).toEqual([]);
  });
});

describe("citedRefs", () => {
  const sent = [{ ref: "S1" }, { ref: "S2" }, { ref: "S3" }];

  it("finds single, grouped, and adjacent markers in first-mention order", () => {
    expect(citedRefs("Due Friday [S2]. Also [S1, S3] and [S2][S1].", sent)).toEqual([
      "S2",
      "S1",
      "S3",
    ]);
  });

  it("ignores refs that were not sent and look-alikes", () => {
    expect(citedRefs("See [S9] and [s1] and S1 and [S1 ] [Source 1]", sent)).toEqual([]);
    expect(citedRefs("No sources here.", sent)).toEqual([]);
  });
});

describe("chatContextSourcePoint", () => {
  const source = (extra: Partial<ChatContextSource> = {}): ChatContextSource => ({
    label: "Pack data",
    kinds: ["pack.thing"],
    search: async () => [],
    resolve: async () => null,
    ...extra,
  });
  const add = (value: unknown) =>
    new ExtensionRegistry().add(chatContextSourcePoint, {
      id: "pack.src",
      pack_id: "pack",
      feature_id: "f",
      value: value as ChatContextSource,
    });

  it("accepts a well-formed source and keeps the object itself", () => {
    const registry = new ExtensionRegistry();
    const value = source();
    registry.add(chatContextSourcePoint, { id: "p.s", pack_id: "p", feature_id: "f", value });
    expect(registry.list(chatContextSourcePoint)[0]?.value).toBe(value);
  });

  it("refuses a source without methods, kinds, or with a kind that is not a plain word", () => {
    expect(() => add({ label: "x", kinds: ["a"] })).toThrow(/context source/);
    expect(() => add(source({ kinds: [] }))).toThrow(/context source/);
    expect(() => add(source({ kinds: ['bad"kind'] }))).toThrow(/context source/);
    expect(() => add(source({ label: "" }))).toThrow(/context source/);
  });
});
