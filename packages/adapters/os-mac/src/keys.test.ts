import { parseHotkey } from "@deskos/core";
import { HelperError } from "@deskos/os-helper";
import { describe, expect, it } from "vitest";
import { CMD, CONTROL, hotkeyArgs, keyCode, MAC_HOTKEYS, macLabel, OPTION, SHIFT } from "./keys.ts";

describe("keyCode", () => {
  it("maps letters, digits, function keys, and named keys to US key positions", () => {
    expect(keyCode("A")).toBe(0x00);
    expect(keyCode("Z")).toBe(0x06);
    expect(keyCode("0")).toBe(0x1d);
    expect(keyCode("1")).toBe(0x12);
    expect(keyCode("9")).toBe(0x19);
    expect(keyCode("F1")).toBe(0x7a);
    expect(keyCode("F12")).toBe(0x6f);
    expect(keyCode("F19")).toBe(0x50);
    expect(keyCode("F20")).toBe(0x5a);
    expect(keyCode("Space")).toBe(0x31);
    expect(keyCode("Backspace")).toBe(0x33);
    expect(keyCode("Delete")).toBe(0x75);
    expect(keyCode("PageDown")).toBe(0x79);
    expect(keyCode("a")).toBeNull();
    expect(keyCode("Nope")).toBeNull();
  });

  it("has no code for F21 to F24, which a Mac keyboard lacks", () => {
    for (const key of ["F21", "F22", "F23", "F24", "F25"]) expect(keyCode(key), key).toBeNull();
  });

  it("has a code for every other key parseHotkey accepts, each one different", () => {
    const keys = [
      ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      ...Array.from({ length: 20 }, (_, i) => `F${i + 1}`),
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
    const codes = keys.map((key) => keyCode(parseHotkey(`Ctrl+${key}`).key));
    for (const [i, code] of codes.entries()) expect(code, keys[i]).not.toBeNull();
    expect(new Set(codes).size).toBe(keys.length);
  });
});

describe("hotkeyArgs", () => {
  it("builds the Carbon modifier mask", () => {
    expect(hotkeyArgs(parseHotkey("Ctrl+Alt+Shift+F19"))).toEqual({
      modifiers: CONTROL | OPTION | SHIFT,
      keyCode: 0x50,
    });
    expect(hotkeyArgs(parseHotkey("cmd+shift+k"))).toEqual({
      modifiers: CMD | SHIFT,
      keyCode: 0x28,
      character: "K",
    });
    expect(hotkeyArgs(parseHotkey("Ctrl+Option+1"))).toEqual({
      modifiers: CONTROL | OPTION,
      keyCode: 0x12,
      character: "1",
    });
  });

  it("refuses keys a Mac does not have", () => {
    expect(() => hotkeyArgs(parseHotkey("Ctrl+Alt+F24"))).toThrow("F24 is not on a Mac keyboard.");
  });
});

describe("Mac hotkey names and refusals", () => {
  it("says Option and Cmd", () => {
    expect(macLabel("Ctrl+Alt+Shift+Meta+1")).toBe("Ctrl+Option+Shift+Cmd+1");
    expect(macLabel("Alt+F5")).toBe("Option+F5");
    expect(MAC_HOTKEYS.label("Meta+Space")).toBe("Cmd+Space");
  });

  it("explains each refusal in the owner's words", () => {
    const fail = (code: string) => new HelperError("no", code, -1);
    expect(MAC_HOTKEYS.failure(fail("taken"), "Cmd+Shift+K")).toBe(
      "Cmd+Shift+K is already used by another app.",
    );
    expect(MAC_HOTKEYS.failure(fail("refused"), "Ctrl+Option+1")).toBe(
      "macOS refused Ctrl+Option+1. Try another combination.",
    );
    expect(MAC_HOTKEYS.failure(fail("refused"), "Option+Shift+1")).toBe(
      "macOS does not allow Option+Shift+1: a hotkey needs Ctrl or Cmd too.",
    );
    expect(MAC_HOTKEYS.failure(new Error("The Mac helper stopped."), "Cmd+1")).toBe(
      "Could not register Cmd+1: The Mac helper stopped.",
    );
  });
});
