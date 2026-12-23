import { parseHotkey } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { hotkeyCode, MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_WIN, virtualKey } from "./keys.ts";

describe("virtualKey", () => {
  it("maps letters, digits, function keys, and named keys", () => {
    expect(virtualKey("A")).toBe(0x41);
    expect(virtualKey("Z")).toBe(0x5a);
    expect(virtualKey("0")).toBe(0x30);
    expect(virtualKey("9")).toBe(0x39);
    expect(virtualKey("F1")).toBe(0x70);
    expect(virtualKey("F12")).toBe(0x7b);
    expect(virtualKey("F24")).toBe(0x87);
    expect(virtualKey("Space")).toBe(0x20);
    expect(virtualKey("Left")).toBe(0x25);
    expect(virtualKey("PageDown")).toBe(0x22);
    expect(virtualKey("F25")).toBeNull();
    expect(virtualKey("a")).toBeNull();
    expect(virtualKey("Nope")).toBeNull();
  });

  it("has a code for every key parseHotkey accepts", () => {
    const keys = [
      ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
      "Space",
      "Enter",
      "Tab",
      "Escape",
      "Backspace",
      "Delete",
      "Up",
      "Down",
      "Left",
      "Right",
      "Home",
      "End",
      "PageUp",
      "PageDown",
    ];
    for (const key of keys) expect(virtualKey(parseHotkey(`Ctrl+${key}`).key), key).not.toBeNull();
  });
});

describe("hotkeyCode", () => {
  it("builds the modifier mask", () => {
    expect(hotkeyCode(parseHotkey("Ctrl+Alt+1"))).toEqual({
      modifiers: MOD_CONTROL | MOD_ALT,
      vk: 0x31,
    });
    expect(hotkeyCode(parseHotkey("Win+Shift+F24"))).toEqual({
      modifiers: MOD_WIN | MOD_SHIFT,
      vk: 0x87,
    });
  });

  it("throws for a key it cannot map", () => {
    expect(() => hotkeyCode({ modifiers: ["Ctrl"], key: "Nope", combo: "Ctrl+Nope" })).toThrow(
      "no key code for Nope",
    );
  });
});
