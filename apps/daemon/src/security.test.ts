import { describe, expect, it } from "vitest";
import {
  bearerToken,
  contentSecurityPolicy,
  hostAllowed,
  isWellFormedToken,
  newToken,
  offeredProtocols,
  originAllowed,
  protocolToken,
  tokensEqual,
} from "./security.ts";

describe("daemon security checks", () => {
  it("makes well-formed, distinct tokens and compares them exactly", () => {
    const a = newToken();
    const b = newToken();
    expect(isWellFormedToken(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(tokensEqual(a, a)).toBe(true);
    expect(tokensEqual(a, b)).toBe(false);
    expect(tokensEqual(a.slice(0, -1), a)).toBe(false);
    expect(tokensEqual("", a)).toBe(false);
    expect(isWellFormedToken("short")).toBe(false);
  });

  it.each([
    ["127.0.0.1:4000", true],
    ["localhost:4000", true],
    ["LOCALHOST:4000", true],
    ["127.0.0.1:4001", false],
    ["127.0.0.1", false],
    ["evil.example:4000", false],
    ["127.0.0.1.evil.example:4000", false],
    ["[::1]:4000", false],
    ["0.0.0.0:4000", false],
    ["", false],
    [undefined, false],
  ])("host %s allowed: %s", (host, ok) => {
    expect(hostAllowed(host, 4000)).toBe(ok);
  });

  it.each([
    [undefined, true],
    ["http://127.0.0.1:4000", true],
    ["http://localhost:4000", true],
    ["https://127.0.0.1:4000", false],
    ["http://127.0.0.1:4001", false],
    ["http://evil.example", false],
    ["null", false],
    ["", false],
  ])("origin %s allowed: %s", (origin, ok) => {
    expect(originAllowed(origin, 4000)).toBe(ok);
  });

  it("reads bearer tokens strictly", () => {
    expect(bearerToken("Bearer abc_DEF-123")).toBe("abc_DEF-123");
    expect(bearerToken("bearer abc")).toBeNull();
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken("Bearer a b")).toBeNull();
    expect(bearerToken("Bearer ")).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });

  it("reads the token subprotocol only when offered exactly once", () => {
    expect(offeredProtocols("deskos.v1, deskos.token.abc")).toEqual([
      "deskos.v1",
      "deskos.token.abc",
    ]);
    expect(offeredProtocols(undefined)).toEqual([]);
    expect(protocolToken(["deskos.v1", "deskos.token.abc"])).toBe("abc");
    expect(protocolToken(["deskos.v1"])).toBeNull();
    expect(protocolToken(["deskos.token.a", "deskos.token.b"])).toBeNull();
    expect(protocolToken(["deskos.token."])).toBeNull();
  });

  it("CSP allows only the daemon's own origins and no framing", () => {
    const csp = contentSecurityPolicy(4000);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("ws://127.0.0.1:4000");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("*");
    expect(csp).not.toContain("unsafe");
  });
});

describe("daemon security checks: edge cases", () => {
  it("tokens must be exactly the token, with nothing before or after", () => {
    const t = newToken();
    expect(isWellFormedToken(`x${t}`)).toBe(false);
    expect(isWellFormedToken(`${t}x`)).toBe(false);
    expect(isWellFormedToken(` ${t}`)).toBe(false);
  });

  it("bearer parsing is anchored and tolerates surrounding whitespace only", () => {
    expect(bearerToken("  Bearer abc  ")).toBe("abc");
    expect(bearerToken("xBearer abc")).toBeNull();
    expect(bearerToken("Token Bearer abc")).toBeNull();
  });

  it("an explicit null origin is treated as absent, the string null is not", () => {
    expect(originAllowed(null, 4000)).toBe(true);
    expect(originAllowed("null", 4000)).toBe(false);
  });

  it("drops empty and padded entries from the offered protocols", () => {
    expect(offeredProtocols(" , deskos.v1 ,, deskos.token.a ")).toEqual([
      "deskos.v1",
      "deskos.token.a",
    ]);
    expect(protocolToken(offeredProtocols(" deskos.token.abc ,"))).toBe("abc");
  });
});
