import type { Hotkey } from "@deskos/core";

/**
 * parseHotkey's combos as RegisterHotKey wants them: a modifier mask and a
 * virtual-key code.
 */

export const MOD_ALT = 0x1;
export const MOD_CONTROL = 0x2;
export const MOD_SHIFT = 0x4;
export const MOD_WIN = 0x8;

const MODIFIER_BITS: Record<Hotkey["modifiers"][number], number> = {
  Ctrl: MOD_CONTROL,
  Alt: MOD_ALT,
  Shift: MOD_SHIFT,
  Meta: MOD_WIN,
};

const NAMED: Record<string, number> = {
  Space: 0x20,
  Enter: 0x0d,
  Tab: 0x09,
  Escape: 0x1b,
  Backspace: 0x08,
  Delete: 0x2e,
  Up: 0x26,
  Down: 0x28,
  Left: 0x25,
  Right: 0x27,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
};

/** The virtual-key code for a key as parseHotkey writes it, or null. */
export function virtualKey(key: string): number | null {
  if (/^[A-Z0-9]$/.test(key)) return key.charCodeAt(0);
  const f = /^F([1-9]|1[0-9]|2[0-4])$/.exec(key);
  if (f) return 0x70 + Number(f[1]) - 1;
  return NAMED[key] ?? null;
}

export function hotkeyCode(hotkey: Hotkey): { modifiers: number; vk: number } {
  const vk = virtualKey(hotkey.key);
  if (vk === null) throw new Error(`no key code for ${hotkey.key}`);
  let modifiers = 0;
  for (const m of hotkey.modifiers) modifiers |= MODIFIER_BITS[m];
  return { modifiers, vk };
}
