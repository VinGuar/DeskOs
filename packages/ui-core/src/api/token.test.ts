import { describe, expect, it } from "vitest";
import { forgetToken, TOKEN_STORAGE_KEY, takeToken } from "./token.ts";

const token = ["abcdefghij", "KLMNOPQRST", "uvwxyz_-01"].join("");

function fakeWindow(hash: string, stored?: string) {
  const store = new Map<string, string>(stored ? [[TOKEN_STORAGE_KEY, stored]] : []);
  const replaced: string[] = [];
  return {
    replaced,
    store,
    win: {
      location: { hash, pathname: "/", search: "?x=1" },
      history: {
        replaceState: (_d: unknown, _u: string, url?: string) => {
          replaced.push(url ?? "");
        },
      },
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    },
  };
}

describe("takeToken", () => {
  it("moves the token from the fragment into sessionStorage and strips the URL", () => {
    const f = fakeWindow(`#token=${token}&view=audit`);
    expect(takeToken(f.win)).toBe(token);
    expect(f.store.get(TOKEN_STORAGE_KEY)).toBe(token);
    expect(f.replaced).toEqual(["/?x=1#view=audit"]);
    expect(f.replaced[0]).not.toContain(token);
  });

  it("strips the fragment entirely when the token was the only thing in it", () => {
    const f = fakeWindow(`#token=${token}`);
    takeToken(f.win);
    expect(f.replaced).toEqual(["/?x=1"]);
  });

  it("falls back to a stored token and ignores malformed ones", () => {
    expect(takeToken(fakeWindow("", token).win)).toBe(token);
    expect(takeToken(fakeWindow("").win)).toBeNull();
    const bad = fakeWindow("#token=<script>");
    expect(takeToken(bad.win)).toBeNull();
    expect(bad.replaced).toEqual(["/?x=1"]);
    expect(bad.store.size).toBe(0);
    expect(takeToken(fakeWindow("", "short").win)).toBeNull();
  });

  it("forgetToken clears it", () => {
    const f = fakeWindow("", token);
    forgetToken(f.win);
    expect(takeToken(f.win)).toBeNull();
  });
});
