/**
 * Turns what a message holds into plain text. All of it is untrusted, so every
 * step takes time in proportion to the input, whatever the input is.
 */

/** Elements whose contents are not text for a reader. */
const HIDDEN = new Set(["style", "script", "head", "title", "template"]);
const LINE = new Set(
  "address article blockquote br div dl dt dd footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table tr ul".split(
    " ",
  ),
);
/** By code point, so no odd characters stand in this file. */
const ENTITIES: Readonly<Record<string, number>> = {
  amp: 0x26,
  lt: 0x3c,
  gt: 0x3e,
  quot: 0x22,
  apos: 0x27,
  nbsp: 0x20,
  copy: 0xa9,
  reg: 0xae,
  trade: 0x2122,
  middot: 0xb7,
  bull: 0x2022,
  hellip: 0x2026,
  ndash: 0x2013,
  mdash: 0x2014,
  lsquo: 0x2018,
  rsquo: 0x2019,
  ldquo: 0x201c,
  rdquo: 0x201d,
  euro: 0x20ac,
  pound: 0xa3,
  zwnj: 0x200c,
  zwj: 0x200d,
  shy: 0xad,
};

export function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]{2,8}));/g,
    (all, d, h, n) => {
      const code = d
        ? Number(d)
        : h
          ? Number.parseInt(h, 16)
          : ENTITIES[(n as string).toLowerCase()];
      return code === undefined || code > 0x10ffff ? all : String.fromCodePoint(code);
    },
  );
}

/**
 * Drops control characters, broken ones, and invisible ones (zero width,
 * direction marks, tags): they can hide text from a reader that a model would still see. Emoji
 * joined by them come apart.
 */
export function visible(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
}

/** One line of visible text. */
export function line(text: string): string {
  return visible(text).replace(/\s+/g, " ").trim();
}

/** The beginning, without half a character at the end. */
export const cut = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : text;

const MAX_LINE = 1000;
/** One line of a sensible length. Cut twice: a huge one is not worth cleaning in full. */
export const short = (text: string): string => cut(line(cut(text, MAX_LINE * 4)), MAX_LINE);

/** Trailing spaces and runs of empty lines go. */
export function tidy(text: string): string {
  return visible(text)
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function htmlToText(html: string): string {
  // Only A to Z, so every position stays the same.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const out: string[] = [];
  const text = (from: number, to: number) => out.push(html.slice(from, to).replace(/\s+/g, " "));
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      text(at, html.length);
      break;
    }
    text(at, open);
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end === -1) break;
      at = end + 3;
      continue;
    }
    if (!/[a-z/!?]/.test(lower.charAt(open + 1))) {
      out.push("<");
      at = open + 1;
      continue;
    }
    const close = html.indexOf(">", open);
    if (close === -1) break;
    at = close + 1;
    const [, slash, name = ""] = /^<(\/?)([a-z0-9]*)/.exec(lower.slice(open, open + 16)) ?? [];
    if (LINE.has(name)) out.push("\n");
    else if (name === "td" || name === "th") out.push(" ");
    if (slash === "" && HIDDEN.has(name)) {
      const end = lower.indexOf(`</${name}`, at);
      if (end === -1) break;
      at = end;
    }
  }
  const lines = decodeEntities(out.join("")).split("\n");
  return tidy(lines.map((l) => l.replace(/\s+/g, " ").trim()).join("\n"));
}
