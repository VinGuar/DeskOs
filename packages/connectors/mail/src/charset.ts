/** Bytes to text, for mail that says how it is written, wrongly, or not at all. */

const ENCODED_WORD = /=\?([^?\s]{1,60})\?([bq])\?([^?\n]{0,5000})\?=/gi;

/** What names no character set, or one that says less than the bytes do. */
const VAGUE = new Set(["", "us-ascii", "ascii", "unknown-8bit"]);

/** As the mail says, else UTF-8, else the old Windows encoding. */
export function bytesToText(bytes: Uint8Array, charset = ""): string {
  const named = charset.trim().toLowerCase();
  if (!VAGUE.has(named)) {
    try {
      return new TextDecoder(named).decode(bytes);
    } catch {
      // No such character set.
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Every character of `text` is one byte. */
export const toBytes = (text: string): Buffer => Buffer.from(text, "latin1");

/** Header text such as `=?utf-8?q?Caf=C3=A9?=`. A character may be split over neighboring words. */
export function decodeWords(text: string): string {
  let out = "";
  let at = 0;
  let run: { charset: string; bytes: Buffer[] } | null = null;
  const flush = () => {
    if (run) out += bytesToText(Buffer.concat(run.bytes), run.charset);
    run = null;
  };
  for (const m of text.matchAll(ENCODED_WORD)) {
    const [all, name = "", how = "", data = ""] = m;
    const between = text.slice(at, m.index);
    const next: boolean = run !== null && between.trim() === "";
    // The language may follow the character set: `utf-8*en`.
    const charset = name.replace(/\*.*$/, "").toLowerCase();
    const bytes =
      how.toLowerCase() === "b"
        ? Buffer.from(data, "base64")
        : toBytes(unhex(data.replaceAll("_", " "), "="));
    const before = run as { charset: string; bytes: Buffer[] } | null;
    if (next && before?.charset === charset) before.bytes.push(bytes);
    else {
      flush();
      // Space between two encoded words is not part of the text.
      if (!next) out += between;
      run = { charset, bytes: [bytes] };
    }
    at = m.index + all.length;
  }
  flush();
  return out + text.slice(at);
}

/** Turns `=E9` or `%E9` into the byte it stands for. */
export function unhex(text: string, mark: "=" | "%"): string {
  const code = mark === "=" ? /=([\da-f]{2})/gi : /%([\da-f]{2})/gi;
  return text.replace(code, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}
