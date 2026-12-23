import type { Hotkey } from "@deskos/core";
import { codeOf, type HotkeyCodec, messageOf } from "@deskos/os-helper";

/**
 * parseHotkey's combos as Carbon's RegisterEventHotKey wants them: a
 * modifier mask and a virtual key code. Codes are key positions on a US
 * keyboard; the helper looks letters and digits up in the current layout
 * and falls back to these.
 */

export const CMD = 0x100;
export const SHIFT = 0x200;
export const OPTION = 0x800;
export const CONTROL = 0x1000;

const MODIFIER_BITS: Record<Hotkey["modifiers"][number], number> = {
  Ctrl: CONTROL,
  Alt: OPTION,
  Shift: SHIFT,
  Meta: CMD,
};

/** kVK_ANSI_* from HIToolbox Events.h. */
const ANSI: Record<string, number> = {
  A: 0x00,
  S: 0x01,
  D: 0x02,
  F: 0x03,
  H: 0x04,
  G: 0x05,
  Z: 0x06,
  X: 0x07,
  C: 0x08,
  V: 0x09,
  B: 0x0b,
  Q: 0x0c,
  W: 0x0d,
  E: 0x0e,
  R: 0x0f,
  Y: 0x10,
  T: 0x11,
  "1": 0x12,
  "2": 0x13,
  "3": 0x14,
  "4": 0x15,
  "6": 0x16,
  "5": 0x17,
  "9": 0x19,
  "7": 0x1a,
  "8": 0x1c,
  "0": 0x1d,
  O: 0x1f,
  U: 0x20,
  I: 0x22,
  P: 0x23,
  L: 0x25,
  J: 0x26,
  K: 0x28,
  N: 0x2d,
  M: 0x2e,
};

/** F1 to F20; a Mac keyboard has no F21 to F24. */
const FUNCTION_KEYS = [
  0x7a, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6d, 0x67, 0x6f, 0x69, 0x6b, 0x71, 0x6a,
  0x40, 0x4f, 0x50, 0x5a,
];

const NAMED: Record<string, number> = {
  Space: 0x31,
  Enter: 0x24,
  Tab: 0x30,
  Escape: 0x35,
  Backspace: 0x33,
  Delete: 0x75,
  Up: 0x7e,
  Down: 0x7d,
  Left: 0x7b,
  Right: 0x7c,
  Home: 0x73,
  End: 0x77,
  PageUp: 0x74,
  PageDown: 0x79,
};

/** The key code for a key as parseHotkey writes it, or null when a Mac has no such key. */
export function keyCode(key: string): number | null {
  const ansi = ANSI[key];
  if (ansi !== undefined) return ansi;
  const f = /^F([1-9]|1[0-9]|2[0-4])$/.exec(key);
  if (f) return FUNCTION_KEYS[Number(f[1]) - 1] ?? null;
  return NAMED[key] ?? null;
}

export function hotkeyArgs(hotkey: Hotkey): {
  modifiers: number;
  keyCode: number;
  character?: string;
} {
  const code = keyCode(hotkey.key);
  if (code === null) throw new Error(`${hotkey.key} is not on a Mac keyboard.`);
  let modifiers = 0;
  for (const m of hotkey.modifiers) modifiers |= MODIFIER_BITS[m];
  const letterOrDigit = /^[A-Z0-9]$/.test(hotkey.key);
  return { modifiers, keyCode: code, ...(letterOrDigit ? { character: hotkey.key } : {}) };
}

/** A combo as a Mac names its keys: Option and Cmd, not Alt and Meta. */
export function macLabel(combo: string): string {
  return combo.replace(/\bAlt\b/, "Option").replace(/\bMeta\b/, "Cmd");
}

export const MAC_HOTKEYS: HotkeyCodec = {
  args: hotkeyArgs,
  label: macLabel,
  failure: (err, label) => {
    switch (codeOf(err)) {
      case "taken":
        return `${label} is already used by another app.`;
      case "refused":
        // macOS 15 refuses hotkeys whose only modifiers are Option and Shift.
        return /\b(Ctrl|Cmd)\b/.test(label)
          ? `macOS refused ${label}. Try another combination.`
          : `macOS does not allow ${label}: a hotkey needs Ctrl or Cmd too.`;
      default:
        return `Could not register ${label}: ${messageOf(err)}`;
    }
  },
};
