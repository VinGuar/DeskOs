import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Json } from "./canonical-json.ts";

describe("canonicalJson", () => {
  it("sorts keys at every level and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,1]},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it("drops undefined object fields like JSON does", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it("encodes primitives", () => {
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson(0)).toBe("0");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(null)).toBe("null");
  });

  it.each([
    ["a function", { f: () => 1 }],
    ["a symbol", { s: Symbol("x") }],
    ["a bigint", { n: 1n }],
    ["NaN", { n: Number.NaN }],
    ["Infinity", [Number.POSITIVE_INFINITY]],
    ["top-level undefined", undefined],
  ])("refuses %s", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });
});

describe("sha256Json", () => {
  it("is stable across key order and changes with any value", () => {
    const a = sha256Json({ to: "x", body: "hi" });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Json({ body: "hi", to: "x" })).toBe(a);
    expect(sha256Json({ to: "x", body: "hi!" })).not.toBe(a);
    expect(sha256Json({ to: "x", body: "hi", extra: 1 })).not.toBe(a);
  });
});
