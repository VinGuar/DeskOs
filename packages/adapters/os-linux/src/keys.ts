import type { Hotkey } from "@deskos/core";
import { codeOf, type HotkeyCodec, messageOf } from "@deskos/os-helper";

/**
 * parseHotkey's combos as XGrabKey wants them: a modifier mask and a
 * keysym, which the helper turns into this keyboard's key code (so the
 * layout decides where a letter is).
 */

export const SHIFT = 1 << 0;
export const CONTROL = 1 << 2;
/** Mod1: Alt on every common keyboard map. */
export const ALT = 1 << 3;
/** Mod4: the Super (Windows) key. */
export const SUPER = 1 << 6;

const MODIFIER_BITS: Record<Hotkey["modifiers"][number], number> = {
  Ctrl: CONTROL,
  Alt: ALT,
  Shift: SHIFT,
  Meta: SUPER,
};

/** X11 keysyms (X11/keysymdef.h). */
const NAMED: Record<string, number> = {
  Space: 0x20,
  Enter: 0xff0d,
  Tab: 0xff09,
  Escape: 0xff1b,
  Backspace: 0xff08,
  Delete: 0xffff,
  Up: 0xff52,
  Down: 0xff54,
  Left: 0xff51,
  Right: 0xff53,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
};

/** The keysym for a key as parseHotkey writes it; null for anything else. */
export function keysym(key: string): number | null {
  // Letters grab by their lower-case keysym, as keyboards report them.
  if (/^[A-Z]$/.test(key)) return key.toLowerCase().charCodeAt(0);
  if (/^[0-9]$/.test(key)) return key.charCodeAt(0);
  const f = /^F([1-9]|1[0-9]|2[0-4])$/.exec(key);
  if (f) return 0xffbe + Number(f[1]) - 1;
  return NAMED[key] ?? null;
}

export function hotkeyArgs(hotkey: Hotkey): { modifiers: number; keysym: number } {
  const sym = keysym(hotkey.key);
  if (sym === null) throw new Error(`${hotkey.key} is not a key DeskOS can bind.`);
  let modifiers = 0;
  for (const m of hotkey.modifiers) modifiers |= MODIFIER_BITS[m];
  return { modifiers, keysym: sym };
}

/** A combo as Linux desktops name the keys: Super, not Meta. */
export function linuxLabel(combo: string): string {
  return combo.replace(/\bMeta\b/, "Super");
}

export const LINUX_HOTKEYS: HotkeyCodec = {
  args: hotkeyArgs,
  label: linuxLabel,
  failure: (err, label) => {
    switch (codeOf(err)) {
      case "taken":
        return `${label} is already used by another program or the desktop.`;
      case "nokey":
        return `${label} cannot be pressed on this keyboard.`;
      default:
        return `Could not register ${label}: ${messageOf(err)}`;
    }
  },
};
