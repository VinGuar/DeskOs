import { ConnectorFailure } from "./connector.ts";

/** What a joiner or an emoji selector may follow: an emoji, a skin tone, a keycap base. */
const EMOJI_BEFORE = "[\\p{Extended_Pictographic}\\u{1f3fb}-\\u{1f3ff}\\ufe0f#*0-9]";

/**
 * Characters nobody sees on the review screen, or that change the order of the
 * others there: control and format characters (zero width ones, direction
 * marks and overrides, tags, soft hyphens), line and paragraph separators,
 * halves of characters, and variation selectors. Text can be hidden in any of
 * them. Only a joiner between emoji and an emoji selector after one are taken,
 * because emoji are made of them.
 */
export const HIDDEN_CHARACTERS = new RegExp(
  [
    "(?![\\t\\n\\r])\\p{Cc}",
    "(?!\\u200d)\\p{Cf}",
    `(?<!${EMOJI_BEFORE})\\u200d`,
    "\\u200d(?!\\p{Extended_Pictographic})",
    "[\\u2028\\u2029\\p{Cs}\\ufe00-\\ufe0d\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}]",
    `(?<!${EMOJI_BEFORE.replace("\\ufe0f", "")})[\\ufe0e\\ufe0f]`,
  ].join("|"),
  "u",
);

/** A draft or act that does not fit its connector. Promises that nothing was sent. */
export function refuseRequest(message: string): ConnectorFailure {
  return new ConnectorFailure("error", message);
}

/** Refuses text the owner could not have reviewed as it will be sent. `what` names it. */
export function checkActText(what: string, text: string, max: number): void {
  if (text.length > max) throw refuseRequest(`the ${what} is longer than ${max} characters`);
  if (HIDDEN_CHARACTERS.test(text)) {
    throw refuseRequest(
      `the ${what} has hidden characters, so it would not be what the owner sees`,
    );
  }
}
