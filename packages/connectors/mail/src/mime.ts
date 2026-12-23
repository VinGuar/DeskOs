import { bytesToText, decodeWords, toBytes, unhex } from "./charset.ts";
import type { MailPart } from "./message.ts";

/**
 * Reads a message as it is sent (RFC 5322 and MIME). It works on text in which
 * every character is one byte, so nothing is decoded before its character set
 * is known. All of it is untrusted: time grows with the input, never faster.
 */

const MAX_DEPTH = 20;
const MAX_PARTS = 1000;
/** Of one part. A header can go on over many lines. */
const MAX_HEADER_LINES = 20_000;
/** What a text is written in. Far more than is kept of it. */
const MAX_TEXT_SOURCE = 8_000_000;
const MAX_BOUNDARY = 200;

/** First of a name wins. Names in lower case, values as bytes. */
export type Headers = ReadonlyMap<string, string>;

export function parseMail(raw: string): { headers: Headers; body: MailPart } {
  return parseEntity(raw, "text/plain", 0, { parts: MAX_PARTS });
}

function parseEntity(
  raw: string,
  usual: string,
  depth: number,
  left: { parts: number },
): { headers: Headers; body: MailPart } {
  const { headers, rest } = splitHeaders(raw);
  const kind = parseField(headers.get("content-type") ?? "");
  const place = parseField(headers.get("content-disposition") ?? "");
  let type = /^[^\s/]+\/[^\s/]+$/.test(kind.value) ? kind.value : usual;
  const parts: MailPart[] = [];
  if (type.startsWith("multipart/")) {
    const boundary = kind.params.get("boundary") ?? "";
    const inside = type === "multipart/digest" ? "message/rfc822" : "text/plain";
    if (depth < MAX_DEPTH) {
      for (const piece of splitParts(rest, boundary)) {
        if (left.parts-- <= 0) break;
        parts.push(parseEntity(piece, inside, depth + 1, left).body);
      }
    }
    // Cut off or badly made. Better its source than nothing.
    if (parts.length === 0) type = "text/plain";
  }
  const encoding = (headers.get("content-transfer-encoding") ?? "").trim().toLowerCase();
  const body: MailPart = {
    type,
    name: param(place.params, "filename") || param(kind.params, "name"),
    attached:
      place.value === "attachment" ||
      (parts.length === 0 && type !== "text/plain" && type !== "text/html"),
    parts,
    size: () => decodedSize(rest, encoding),
    text: () =>
      bytesToText(decodeBody(rest.slice(0, MAX_TEXT_SOURCE), encoding), kind.params.get("charset")),
  };
  return { headers, body };
}

function splitHeaders(raw: string): { headers: Headers; rest: string } {
  const lines = new Map<string, string[]>();
  let current: string[] = [];
  let at = 0;
  for (let count = 0; at < raw.length; count++) {
    const end = raw.indexOf("\n", at);
    const line = raw.slice(at, end === -1 ? raw.length : end).replace(/\r$/, "");
    const next = end === -1 ? raw.length : end + 1;
    if (line === "") {
      at = next;
      break;
    }
    if (/^[ \t]/.test(line)) {
      if (count < MAX_HEADER_LINES) current.push(line);
    } else {
      const name = /^([!-9;-~]{1,200})[ \t]{0,20}:/.exec(line);
      // Some leave out the empty line.
      if (!name) break;
      const key = (name[1] ?? "").toLowerCase();
      current = [line.slice(name[0].length)];
      if (count < MAX_HEADER_LINES && !lines.has(key)) lines.set(key, current);
    }
    at = next;
  }
  const headers = new Map([...lines].map(([name, value]) => [name, value.join("").trim()]));
  return { headers, rest: raw.slice(at) };
}

function splitParts(body: string, boundary: string): string[] {
  if (boundary === "" || boundary.length > MAX_BOUNDARY) return [];
  // Searched in place: a copy with a line break in front would be kept alive by
  // every part sliced from it, at every level of nesting.
  const dash = `--${boundary}`;
  const parts: string[] = [];
  let from = -1;
  const end = (to: number) => {
    if (from !== -1) parts.push(body.slice(from, Math.max(from, to)).replace(/\r$/, ""));
  };
  /** Where the next boundary line begins: at the start, or after a line break. */
  const find = (after: number): number => {
    if (after === 0 && body.startsWith(dash)) return 0;
    const at = body.indexOf(`\n${dash}`, Math.max(0, after - 1));
    return at === -1 ? -1 : at + 1;
  };
  for (let at = find(0); at !== -1; at = find(at + dash.length)) {
    const after = at + dash.length;
    const lineEnd = body.indexOf("\n", after);
    const tail = body.slice(after, lineEnd === -1 ? body.length : lineEnd);
    // A longer boundary of an inner part may begin the same way.
    const [, closing] = /^(--)?[ \t\r]{0,100}$/.exec(tail) ?? [null];
    if (closing === null) continue;
    // The line break before the boundary belongs to it.
    end(at - 1);
    from = lineEnd === -1 || closing !== undefined ? -1 : lineEnd + 1;
    if (from === -1 || parts.length >= MAX_PARTS) return parts;
  }
  end(body.length);
  return parts;
}

interface Field {
  readonly value: string;
  readonly params: ReadonlyMap<string, string>;
}

/** `text/plain; charset="utf-8"; format=flowed`. Names in lower case. */
function parseField(field: string): Field {
  const params = new Map<string, string>();
  let at = field.indexOf(";");
  const value = (at === -1 ? field : field.slice(0, at)).trim().toLowerCase();
  while (at !== -1 && params.size < 200) {
    const equals = field.indexOf("=", at);
    if (equals === -1) break;
    // What stands before without a value is skipped.
    const name = field.slice(field.lastIndexOf(";", equals) + 1, equals);
    let i = equals + 1;
    while (field.charAt(i) === " " || field.charAt(i) === "\t") i++;
    let said = "";
    if (field.charAt(i) === '"') {
      for (i++; i < field.length && field.charAt(i) !== '"'; i++) {
        if (field.charAt(i) === "\\") i++;
        said += field.charAt(i);
      }
      at = field.indexOf(";", i);
    } else {
      at = field.indexOf(";", i);
      said = field.slice(i, at === -1 ? field.length : at).trim();
    }
    const key = name.trim().toLowerCase();
    if (!params.has(key)) params.set(key, said);
  }
  return { value, params };
}

/** A parameter with any characters, in the ways of RFC 2231 or as an encoded word. */
function param(params: ReadonlyMap<string, string>, name: string): string {
  const plain = params.get(name);
  const whole = params.get(`${name}*`);
  const pieces: string[] = [];
  let charset = "";
  const add = (text: string, isFirst: boolean) => {
    const [, set = "", rest = text] = (isFirst && /^([^']*)'[^']*'(.*)$/s.exec(text)) || [];
    if (isFirst) charset = set;
    pieces.push(unhex(rest, "%"));
  };
  if (whole !== undefined) add(whole, true);
  else {
    for (let n = 0; ; n++) {
      const encoded = params.get(`${name}*${n}*`);
      const piece = encoded ?? params.get(`${name}*${n}`);
      if (piece === undefined) break;
      if (encoded === undefined) pieces.push(piece);
      else add(encoded, n === 0);
    }
  }
  if (pieces.length > 0) return bytesToText(toBytes(pieces.join("")), charset);
  return plain === undefined ? "" : decodeWords(bytesToText(toBytes(plain)));
}

function decodeBody(body: string, encoding: string): Buffer {
  if (encoding === "base64") return Buffer.from(body, "base64");
  if (encoding === "quoted-printable") return toBytes(quotedPrintable(body));
  return toBytes(body);
}

function quotedPrintable(body: string): string {
  const out: string[] = [];
  const lines = body.split("\n");
  for (const [i, line] of lines.entries()) {
    let end = line.length;
    while (end > 0 && " \t\r".includes(line.charAt(end - 1))) end--;
    // An equals sign at the end: the line goes on.
    if (line.charAt(end - 1) === "=") out.push(line.slice(0, end - 1));
    else out.push(line.slice(0, end), i === lines.length - 1 ? "" : "\n");
  }
  return unhex(out.join(""), "=");
}

function decodedSize(body: string, encoding: string): number | undefined {
  if (encoding === "quoted-printable") {
    return body.length > MAX_TEXT_SOURCE ? undefined : quotedPrintable(body).length;
  }
  if (encoding !== "base64") return body.length;
  let count = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    // Not white space and not the padding.
    if (c > 0x20 && c !== 0x3d) count++;
  }
  return Math.floor((count * 3) / 4);
}
