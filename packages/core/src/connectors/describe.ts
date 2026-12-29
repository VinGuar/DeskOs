import type { DescribedKind, ItemDescription, RawItem } from "./connector.ts";

/**
 * Describing the item shapes more than one connector shares (F13): chat
 * messages (`ChatMessageData`), calendar events (Google's event shape, which
 * the iCalendar and Outlook connectors follow), and documents. Data comes
 * from outside and is read field by field: a field of the wrong type is left
 * out, never trusted.
 */

const MAX_PEOPLE = 20;

export function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** `Label: value` lines for the values that are there. */
export function fieldLines(fields: readonly [string, string | undefined][]): string {
  return fields
    .filter((f): f is [string, string] => f[1] !== undefined && f[1] !== "")
    .map(([k, v]) => `${k}: ${v.replace(/\s+/g, " ")}`)
    .join("\n");
}

/** The lines, then what was written, with a blank line between. */
export function described(
  kind: DescribedKind,
  title: string,
  lines: string,
  body: string | undefined,
  extra: { link?: unknown; reply?: ItemDescription["reply"] } = {},
): ItemDescription {
  const link = httpsLink(extra.link);
  return {
    kind,
    title,
    text: [lines, body ?? ""].filter((s) => s !== "").join("\n\n"),
    ...(link === undefined ? {} : { link }),
    ...(extra.reply === undefined ? {} : { reply: extra.reply }),
  };
}

/** Only https addresses are kept: anything else is not opened from DeskOS. */
export function httpsLink(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 2048) return undefined;
  try {
    return new URL(v).protocol === "https:" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** `Name <address>`, the name, or the address. */
export function personName(v: unknown): string | undefined {
  const p = record(v);
  if (!p) return text(v);
  const name = text(p.displayName) ?? text(p.name);
  const address = text(p.email);
  if (name && address && name !== address) return `${name} <${address}>`;
  return name ?? address;
}

export function people(v: unknown, omitted = false): string | undefined {
  if (!Array.isArray(v)) return undefined;
  const names = v.map(personName).filter((n): n is string => n !== undefined);
  if (names.length === 0) return undefined;
  const shown = names.slice(0, MAX_PEOPLE).join(", ");
  const more = names.length - MAX_PEOPLE;
  if (more > 0) return `${shown}, and ${more} more`;
  return omitted ? `${shown}, and others` : shown;
}

/** A purged item says so, so nobody takes the missing text for an empty one. */
export function purgedNote(item: RawItem & { purged_at?: string }): string | undefined {
  return item.purged_at === undefined
    ? undefined
    : "(What was written was deleted after the retention period.)";
}

/** A chat message from any connector. `reply` says where an answer would be drafted. */
export function describeChatMessage(
  item: RawItem & { purged_at?: string },
  opts: { provider: string; reply?: ItemDescription["reply"] },
): ItemDescription | null {
  const data = record(item.data);
  if (!data) return null;
  const from = text(record(data.from)?.name) ?? (data.from_me === true ? "me" : undefined);
  const channel = text(data.channel);
  const body = text(data.text);
  const files = Array.isArray(data.files) ? data.files.filter((f) => text(f)) : [];
  const where = channel ? ` in ${channel}` : "";
  const start = body ? body.split("\n")[0]?.slice(0, 80) : undefined;
  const title = `${from ?? "Someone"}${where}${start ? `: ${start}` : ""}`;
  const lines = fieldLines([
    ["From", from],
    ["Where", channel ? `${channel} (${opts.provider})` : opts.provider],
    ["When", item.occurred_at],
    ["Kind", data.direct === true ? "direct message" : undefined],
    ["In a thread", text(data.thread_id) ? "yes, a reply" : undefined],
    ["Names me", data.mentions_me === true ? "yes" : undefined],
    ["Files", files.length > 0 ? files.join(", ") : undefined],
  ]);
  const cut = data.text_cut === true ? "\n[only the beginning was kept]" : "";
  return described("message", title, lines, body ? `${body}${cut}` : purgedNote(item), {
    link: data.link,
    ...(opts.reply === undefined ? {} : { reply: opts.reply }),
  });
}

function when(v: unknown): string | undefined {
  const t = record(v);
  if (!t) return undefined;
  const date = text(t.date);
  if (date) return `${date} (all day)`;
  const at = text(t.dateTime);
  const zone = text(t.timeZone);
  return at && zone ? `${at} (${zone})` : at;
}

/** A calendar event in Google's shape, also from the iCalendar and Outlook connectors. */
export function describeCalendarEvent(
  item: RawItem & { purged_at?: string },
  opts: { provider: string },
): ItemDescription | null {
  const data = record(item.data);
  if (!data) return null;
  const start = when(data.start);
  const end = when(data.end);
  const calendar = text(record(data.calendar)?.name);
  const me = Array.isArray(data.attendees)
    ? data.attendees.map(record).find((a) => a?.self === true)
    : undefined;
  const lines = fieldLines([
    ["When", start && end ? `${start} to ${end}` : start],
    ["Where", text(data.location)],
    ["Calendar", calendar ? `${calendar} (${opts.provider})` : opts.provider],
    ["Organizer", personName(data.organizer)],
    ["People", people(data.attendees, data.attendeesOmitted === true)],
    ["My answer", text(me?.responseStatus)],
    ["Status", data.status === "tentative" ? "tentative" : undefined],
    ["Video call", httpsLink(data.hangoutLink)],
  ]);
  return described(
    "event",
    text(data.summary) ?? "(no title)",
    lines,
    text(data.description) ?? purgedNote(item),
    { link: data.htmlLink },
  );
}

/** A document: a title and its text, from a folder, a drive, or a tool. */
export function describeDocument(
  item: RawItem & { purged_at?: string },
  opts: { provider: string },
): ItemDescription | null {
  const data = record(item.data);
  if (!data) return null;
  const lines = fieldLines([
    ["Source", opts.provider],
    ["Path", text(data.path)],
    ["Address", text(data.address)],
    ["Owners", people(data.owners)],
    ["Last edited by", personName(data.edited_by)],
    ["Last changed", item.occurred_at],
    ["About", text(data.description)],
    ["Could not be read", text(data.unread)?.replace(/_/g, " ")],
  ]);
  const body = text(data.text);
  const cut = data.text_cut === true ? "\n[only the beginning was kept]" : "";
  return described(
    "document",
    text(data.title) ?? "(untitled)",
    lines,
    body ? `${body}${cut}` : purgedNote(item),
    { link: data.link },
  );
}
