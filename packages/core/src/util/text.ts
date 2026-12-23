/** Cleaning of text from outside. Every step takes time in proportion to the input. */

/**
 * Drops control characters, broken ones, and invisible ones (zero width,
 * direction marks, tags): they can hide text from a reader that a model would still see. Emoji
 * joined by them come apart.
 */
export function visibleText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
}

/** One line of visible text. */
export function oneLine(text: string): string {
  return visibleText(text).replace(/\s+/g, " ").trim();
}

/** The beginning, without half a character at the end. */
export const cutText = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : text;

const MAX_LINE = 1000;
/** One line of a sensible length. Cut twice: a huge one is not worth cleaning in full. */
export const shortLine = (text: string): string =>
  cutText(oneLine(cutText(text, MAX_LINE * 4)), MAX_LINE);

/** Visible text without trailing spaces and runs of empty lines. */
export function tidyText(text: string): string {
  return visibleText(text)
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
