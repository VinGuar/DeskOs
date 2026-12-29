import {
  type ChatMessageData,
  cutText,
  oneLine,
  type RawItem,
  shortLine,
  tidyText,
} from "@deskos/core";
import type { Message } from "./schemas.ts";

const MAX_TEXT = 20_000;
/** Cut before cleaning: a huge text is not worth cleaning in full. */
const MAX_RAW = MAX_TEXT * 4;
const MAX_FILES = 50;
/** Names looked up for one message. People beyond that stay ids. */
const MAX_NAMED = 20;

/** What people and bots say. The rest is Slack's own notes, like who joined. */
const SPOKEN = new Set([
  undefined,
  "bot_message",
  "file_share",
  "me_message",
  "thread_broadcast",
  "assistant_app_thread",
]);
export const isSpoken = (m: Message): boolean => !m.hidden && SPOKEN.has(m.subtype);
/** What stays of a deleted message that has replies. */
export const isDeleted = (m: Message): boolean => m.subtype === "tombstone";

export interface Place {
  readonly chat: string;
  /** The channel's name, or whom the owner talks with. */
  readonly name: string;
  readonly direct: boolean;
  /** The owner's id. */
  readonly me: string;
  /** The workspace's address, for links. */
  readonly url: string | undefined;
}

const itemId = (chat: string, ts: string): string => `${chat}:${ts}`;

export function goneItem(chat: string, ts: string): RawItem {
  const id = itemId(chat, ts);
  return { source_id: `message:${id}`, kind: "chat.message", data: { id, status: "deleted" } };
}

/** Null when there is nothing in it to read. `names` holds people by id. */
export function toItem(
  message: Message,
  place: Place,
  names: ReadonlyMap<string, string>,
): RawItem | null {
  const { ts, thread_ts: thread, user } = message;
  const raw = rawText(message);
  const text = tidyText(plainText(cutText(raw, MAX_RAW), names));
  const files = message.files.map((f) => oneLine(f.name)).filter((name) => name !== "");
  if (text === "" && files.length === 0) return null;
  const id = itemId(place.chat, ts);
  const name = shortLine(message.username ?? "") || (user && names.get(user)) || user;
  const channel = shortLine(place.name);
  const isReply = thread !== undefined && thread !== ts;
  const data: ChatMessageData = {
    id,
    ...(name ? { from: { ...(user ? { id: user } : {}), name } } : {}),
    ...(channel === "" ? {} : { channel }),
    text: cutText(text, MAX_TEXT),
    ...(text.length > MAX_TEXT || raw.length > MAX_RAW ? { text_cut: true } : {}),
    ...(files.length === 0 ? {} : { files: files.slice(0, MAX_FILES).map(shortLine) }),
    ...(isReply ? { thread_id: itemId(place.chat, thread) } : {}),
    ...(place.url === undefined ? {} : { link: linkTo(place.url, place.chat, message) }),
    ...(place.direct ? { direct: true } : {}),
    ...(user === place.me ? { from_me: true } : {}),
    ...(mentioned(raw).has(place.me) ? { mentions_me: true } : {}),
  };
  const at = Number(ts) * 1000;
  return {
    source_id: `message:${id}`,
    kind: "chat.message",
    // Core takes years of four digits only.
    ...(at < 253_402_300_800_000 ? { occurred_at: new Date(at).toISOString() } : {}),
    data,
    // What somebody wrote, deleted after the retention period (SPEC 9.8).
    raw: ["text"],
  };
}

/** The people whose names `toItem` wants: the writer, and those the text names. */
export function peopleIn(message: Message): string[] {
  const { user, username } = message;
  const writer = user !== undefined && !username ? [user] : [];
  return [...new Set([...writer, ...mentioned(rawText(message))])].slice(0, MAX_NAMED);
}

function mentioned(raw: string): Set<string> {
  return new Set([...raw.matchAll(/<@([UW][A-Z0-9]{2,30})(?:\|[^<>]*)?>/g)].map((m) => m[1] ?? ""));
}

/** The text, or what a bot put elsewhere. Previews of links are other people's words: left out. */
function rawText({ text, blocks, attachments }: Message): string {
  const own =
    text.trim() !== ""
      ? [text]
      : blocks.flatMap((b) => [b.text, ...b.fields, ...b.elements.map((e) => e.text)]);
  const attached = attachments
    .filter((a) => a.from_url === "")
    .flatMap((a) => {
      const parts = [a.pretext, a.title, a.text].filter((t) => t.trim() !== "");
      return parts.length > 0 ? parts : [a.fallback];
    });
  return [...own, ...attached].filter((t) => t.trim() !== "").join("\n");
}

/** Slack's markup as a person would see it. */
export function plainText(raw: string, names: ReadonlyMap<string, string>): string {
  return raw.replace(/<([^<>]*)>|&(?:amp|lt|gt);/g, (whole, inside: string | undefined) =>
    inside === undefined ? unescaped(whole) : readMark(inside, names),
  );
}

function readMark(inside: string, names: ReadonlyMap<string, string>): string {
  const bar = inside.indexOf("|");
  const target = unescaped(bar < 0 ? inside : inside.slice(0, bar));
  const label = bar < 0 ? "" : unescaped(inside.slice(bar + 1)).trim();
  const id = target.slice(1);
  const marked = (sign: string, name: string) => (name.startsWith(sign) ? name : sign + name);
  if (target.startsWith("@")) return marked("@", names.get(id) || label || id);
  if (target.startsWith("#")) return marked("#", label || id);
  if (target.startsWith("!subteam^")) return marked("@", label || "group");
  if (target.startsWith("!date^")) return label;
  if (target.startsWith("!")) return marked("@", label || id);
  const shown = target.replace(/^(?:mailto|tel):/, "");
  // The address stays next to its label: a label can claim to lead elsewhere.
  return label === "" || label === target || label === shown ? shown : `${label} (${shown})`;
}

const ESCAPED: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };
const unescaped = (text: string): string =>
  text.replace(/&(?:amp|lt|gt);/g, (c) => ESCAPED[c] ?? c);

function linkTo(url: string, chat: string, { ts, thread_ts: thread }: Message): string {
  const link = `${url}archives/${chat}/p${ts.replace(".", "")}`;
  return thread === undefined || thread === ts ? link : `${link}?thread_ts=${thread}&cid=${chat}`;
}
