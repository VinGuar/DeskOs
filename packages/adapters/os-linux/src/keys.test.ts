import { parseHotkey } from "@deskos/core";
import { HelperError } from "@deskos/os-helper";
import { describe, expect, it } from "vitest";
import {
  ALT,
  CONTROL,
  hotkeyArgs,
  keysym,
  LINUX_HOTKEYS,
  linuxLabel,
  SHIFT,
  SUPER,
} from "./keys.ts";

function args(combo: string) {
  return hotkeyArgs(parseHotkey(combo));
}

describe("keysym", () => {
  it("gives letters their lower-case keysym and digits their own", () => {
    expect(keysym("A")).toBe(0x61);
    expect(keysym("Z")).toBe(0x7a);
    expect(keysym("0")).toBe(0x30);
    expect(keysym("9")).toBe(0x39);
  });

  it("knows F1 to F24 and the named keys", () => {
    expect(keysym("F1")).toBe(0xffbe);
    expect(keysym("F12")).toBe(0xffc9);
    expect(keysym("F24")).toBe(0xffd5);
    expect(keysym("Space")).toBe(0x20);
    expect(keysym("Enter")).toBe(0xff0d);
    expect(keysym("Escape")).toBe(0xff1b);
    expect(keysym("PageDown")).toBe(0xff56);
    expect(keysym("Delete")).toBe(0xffff);
  });

  it("has a keysym for every key parseHotkey accepts, each one different", () => {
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
    const syms = keys.map((key) => keysym(parseHotkey(`Ctrl+${key}`).key));
    for (const [i, sym] of syms.entries()) expect(sym, keys[i]).not.toBeNull();
    expect(new Set(syms).size).toBe(keys.length);
  });

  it("refuses anything else", () => {
    for (const key of ["F0", "F25", "a", "AB", "", "Insert", "€"])
      expect(keysym(key), key).toBeNull();
  });
});

describe("hotkeyArgs", () => {
  it("adds up the modifier mask the way XGrabKey wants it", () => {
    expect(args("Ctrl+Alt+Shift+F24")).toEqual({
      modifiers: CONTROL | ALT | SHIFT,
      keysym: 0xffd5,
    });
    expect(args("Meta+K")).toEqual({ modifiers: SUPER, keysym: 0x6b });
    expect(args("Ctrl+1")).toEqual({ modifiers: CONTROL, keysym: 0x31 });
    expect([SHIFT, CONTROL, ALT, SUPER]).toEqual([1, 4, 8, 64]);
  });
});

describe("LINUX_HOTKEYS", () => {
  it("calls the Meta key Super", () => {
    expect(linuxLabel("Ctrl+Meta+K")).toBe("Ctrl+Super+K");
    expect(LINUX_HOTKEYS.label("Alt+Shift+1")).toBe("Alt+Shift+1");
  });

  it("says why a hotkey could not be registered", () => {
    const failure = (code: string) =>
      LINUX_HOTKEYS.failure(new HelperError("X said no.", code), "Ctrl+Alt+K");
    expect(failure("taken")).toBe("Ctrl+Alt+K is already used by another program or the desktop.");
    expect(failure("nokey")).toBe("Ctrl+Alt+K cannot be pressed on this keyboard.");
    expect(failure("refused")).toBe("Could not register Ctrl+Alt+K: X said no.");
  });
});
