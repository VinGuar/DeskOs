/** The file as a whole cannot be read. The message is safe to show: it never quotes the file. */
export class IcsError extends Error {
  override readonly name = "IcsError";
}

export interface Property {
  /** Upper case. */
  readonly name: string;
  /** Names in upper case. Only the first value of a parameter with several. */
  readonly params: ReadonlyMap<string, string>;
  /** As written, still escaped. */
  readonly value: string;
}

export interface Component {
  readonly name: string;
  readonly properties: Property[];
  readonly children: Component[];
}

const MAX_DEPTH = 8;

/**
 * Reads an iCalendar file (RFC 5545) into its calendars. A file that ends early
 * is refused: whoever compares it with the last one would take the missing
 * events for deleted ones.
 */
export function parseCalendars(bytes: Uint8Array): Component[] {
  const calendars: Component[] = [];
  const open: Component[] = [];
  for (const line of unfold(bytes)) {
    if (line.trim() === "") continue;
    const property = parseLine(line);
    if (open.length === 0) {
      if (property?.name !== "BEGIN" || !isNamed(property, "VCALENDAR")) {
        throw new IcsError("this is not a calendar file");
      }
    }
    // A broken line costs that line, as in other calendar apps.
    if (!property) continue;
    const parent = open.at(-1);
    if (property.name === "BEGIN") {
      if (open.length >= MAX_DEPTH) throw new IcsError("the calendar file is nested too deep");
      const child = { name: property.value.trim().toUpperCase(), properties: [], children: [] };
      (parent?.children ?? calendars).push(child);
      open.push(child);
    } else if (property.name === "END") {
      if (!isNamed(property, parent?.name ?? "")) {
        throw new IcsError("the calendar file is damaged: a part of it does not end");
      }
      open.pop();
    } else {
      parent?.properties.push(property);
    }
  }
  if (calendars.length === 0) throw new IcsError("the calendar file is empty");
  if (open.length > 0) throw new IcsError("the calendar file ends too early");
  return calendars;
}

const isNamed = (property: Property, name: string): boolean =>
  property.value.trim().toUpperCase() === name;

/**
 * Long lines are folded: a line break and one blank in the middle of them. That
 * can split a character, so they are joined as bytes and decoded after.
 */
function unfold(bytes: Uint8Array): string[] {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const joined = Buffer.from(raw.replace(/\r?\n[ \t]/g, ""), "latin1");
  return new TextDecoder("utf-8").decode(joined).split(/\r\n|\n|\r/);
}

/** `NAME;PARAM=value;PARAM="quoted: value":the value` */
function parseLine(line: string): Property | null {
  const colon = findColon(line);
  if (colon === -1) return null;
  const [name = "", ...params] = splitOutsideQuotes(line.slice(0, colon), ";");
  if (!/^[A-Za-z0-9-]+$/.test(name)) return null;
  const map = new Map<string, string>();
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq < 1) continue;
    const key = param.slice(0, eq).toUpperCase();
    const [first = ""] = splitOutsideQuotes(param.slice(eq + 1), ",");
    if (!map.has(key)) map.set(key, unquote(first));
  }
  return { name: name.toUpperCase(), params: map, value: line.slice(colon + 1) };
}

function findColon(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) return i;
  }
  // A quote that never closes: some apps write names as they are.
  return line.indexOf(":");
}

function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') quoted = !quoted;
    else if (text[i] === separator && !quoted) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

/** Parameter values have their own escapes (RFC 6868): `^n`, `^'`, `^^`. */
const unquote = (value: string): string =>
  value
    .replaceAll('"', "")
    .replace(/\^([n'^])/g, (_, c: string) => (c === "n" ? "\n" : c === "'" ? '"' : "^"));

/** The value of a text property. */
export const unescapeText = (value: string): string =>
  value.replace(/\\([\s\S])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));

export const first = (component: Component, name: string): Property | undefined =>
  component.properties.find((p) => p.name === name);

export const all = (component: Component, name: string): Property[] =>
  component.properties.filter((p) => p.name === name);
