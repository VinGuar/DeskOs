import { createHash } from "node:crypto";
import {
  type ActRequest,
  type ActResult,
  type Approval,
  type ChatMessageData,
  type Clock,
  type Connector,
  cutText,
  type Draft,
  type DraftRequest,
  describeChatMessage,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type RawItem,
  refuseRequest,
  shortLine,
  systemClock,
  type TriageNote,
  triageChatMessage,
} from "@deskos/core";
import { type SlackClient, SlackFailure } from "./client.ts";
import { decodeCursor, MAX_OWED, type Round, type SlackCursor } from "./cursor.ts";
import { type Endpoint, endpoints, SLACK_SCOPES, SLACK_WRITE_SCOPES, writes } from "./endpoints.ts";
import { goneItem, isDeleted, isSpoken, type Place, peopleIn, toItem } from "./message.ts";
import type { Conversation, Identity, Message, Page } from "./schemas.ts";
import {
  type Destination,
  MESSAGE,
  type MessageToSend,
  messagePreview,
  readMessage,
} from "./send.ts";

/** The most channels one connector reads: each costs a request every round. */
export const MAX_CHANNELS = 50;
const DAY = 86_400;
/** The first round goes back this far, in seconds. */
const PAST = 30 * DAY;
/** Each round looks again at messages this much older, for new replies and edits. */
const LOOK_BACK = 7 * DAY;
/** Rounds overlap by this much, in case this machine's clock is ahead of Slack's. */
const OVERLAP = 5 * 60;
/** A call starts on nothing further after this many requests, items, or ms. The host allows 60 s. */
const MAX_REQUESTS = 40;
const MAX_ITEMS = 500;
const ENOUGH_MS = 15_000;
/** Slack failing on one conversation this often: the others go on without it. */
const MAX_TRIES = 3;
/** How much of the message a reply answers is quoted to the owner. */
const MAX_QUOTE = 300;
const NAME_LASTS_MS = DAY * 1000;
/** The owner left, or it is gone: nothing to report. */
const NOT_THERE = new Set(["channel_not_found", "not_in_channel"]);

export interface SlackConnectorOptions {
  id: string;
  client: SlackClient;
  /** Channels to read, by name or id. Direct and group messages are always read. */
  channels: readonly string[];
  clock?: Clock;
}

/** What one round reads. Kept in memory, asked for again after a restart. */
interface Scene {
  readonly upto: string;
  readonly identity: Identity;
  /** By id. */
  readonly chats: readonly Conversation[];
  readonly scope: string;
}

interface Asking {
  readonly signal: AbortSignal;
  requests: number;
}

/** What one call has so far. */
interface Work extends Asking {
  readonly scene: Scene;
  readonly items: RawItem[];
  readonly started: number;
  /** Things finished. Without any, the call must not stop early, or it would never get on. */
  steps: number;
  at: Round;
}

/**
 * Direct messages, group messages, and the selected channels, with their
 * threads. Slack has no list of changes, so each round asks every conversation
 * what is new, and looks at the last week again for new replies and edits.
 * Design: DECISIONS.md "Slack connector (M4-T03, part 2)". Acts: "Slack
 * messages (M4-T06, part 4)".
 */
export class SlackConnector implements Connector {
  readonly id: string;
  readonly kind = "chat";
  readonly provider = "slack";
  readonly capabilities = ["read", "draft", "act"] as const;
  readonly #client: SlackClient;
  readonly #clock: Clock;
  readonly #channels: readonly string[];
  #scene: Scene | null = null;
  readonly #names = new Map<string, { name: string; until: number }>();
  /** By conversation: how often Slack failed on it in a row. */
  readonly #failures = new Map<string, number>();
  /** Conversations passed over, and from when on their messages are still wanted. */
  readonly #owed = new Map<string, string>();

  constructor(opts: SlackConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#clock = opts.clock ?? systemClock;
    this.#channels = [...new Set(opts.channels.map(channelKey))].filter(Boolean).sort();
  }

  /**
   * Failures are thrown: the host turns them into a status. Looks at the
   * permissions and the channels too, so a mistake shows when connecting.
   */
  /** An item in words, for Ask (F13). A reply goes to the thread the message is in. */
  describe(item: RawItem): ItemDescription | null {
    if (item.kind !== "chat.message") return null;
    const data = item.data as { id?: unknown; thread_id?: unknown };
    const thread = typeof data.thread_id === "string" ? data.thread_id : data.id;
    return describeChatMessage(item, {
      provider: "Slack",
      ...(typeof thread === "string" ? { reply: { type: MESSAGE, target: thread } } : {}),
    });
  }

  /**
   * What it asks of the owner, for triage (F4). A direct conversation is one
   * matter, also when parts of it are in threads: ids begin with the chat's.
   */
  triage(item: RawItem): TriageNote | null {
    if (item.kind !== "chat.message") return null;
    const { id, direct } = item.data as { id?: unknown; direct?: unknown };
    const chat = direct === true && typeof id === "string" ? id.split(":")[0] : undefined;
    return triageChatMessage(item, chat ? { conversation: chat } : {});
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.identity(), signal);
    const { granted } = this.#client;
    const lacking = granted === null ? [] : SLACK_SCOPES.filter((scope) => !granted.has(scope));
    if (lacking.length > 0) {
      const message = `the Slack app lacks permissions: ${lacking.join(", ")}`;
      return { status: "error", message };
    }
    const { missing } = await this.#conversations(signal);
    const unable =
      this.#client.writes && SLACK_WRITE_SCOPES.some((scope) => granted?.has(scope) === false);
    const problems = [
      ...(unable
        ? [`the Slack app may not send messages: it lacks ${SLACK_WRITE_SCOPES.join(", ")}`]
        : []),
      ...(missing > 0
        ? [`${count(missing, "selected channel")} not found among those you are in`]
        : []),
      ...(this.#owed.size > 0 ? [`Slack failed on ${count(this.#owed.size, "conversation")}`] : []),
    ];
    if (problems.length === 0) return { status: "ok" };
    return { status: "degraded", message: problems.join("; ") };
  }

  /** Only reads from Slack: an id says nothing, so the owner is shown where the message goes. */
  async draft(req: DraftRequest, signal: AbortSignal): Promise<Draft> {
    const message = readMessage(req);
    const destination = await this.#destination(message, signal);
    return {
      type: req.type,
      target: req.target,
      preview: messagePreview(message, destination),
      params: { text: message.text },
    };
  }

  /** Checks all of it again: the owner may have left the conversation, or changed the config. */
  async act(req: ActRequest, _approval: Approval, signal: AbortSignal): Promise<ActResult> {
    const message = readMessage(req);
    const { chat, text, thread } = message;
    await this.#destination(message, signal);
    const posted = await this.#client.post(writes.message(chat, text, thread), signal);
    return posted === null ? {} : { ref: `message:${posted.channel}:${posted.ts}` };
  }

  /** Refuses conversations this connector does not read, and answers to what is not there. */
  async #destination(
    { chat: id, thread }: MessageToSend,
    signal: AbortSignal,
  ): Promise<Destination> {
    const { chats } = await this.#conversations(signal);
    const chat = chats.find((c) => c.id === id);
    if (chat === undefined) {
      throw refuseRequest(
        "nothing was sent: that conversation is not a direct one or a selected channel you are in",
      );
    }
    const asking: Asking = { signal, requests: 0 };
    const title = shortLine(await this.#title(chat, asking)) || chat.id;
    const name = isDirect(chat) ? title : `#${title}`;
    if (thread === undefined) return { name };

    const page = await this.#get(endpoints.message(id, thread), asking).catch((err: unknown) => {
      if (err instanceof SlackFailure && err.code === "thread_not_found") return null;
      throw err;
    });
    const root = page?.items.find((m) => m.ts === thread);
    if (root === undefined || isDeleted(root)) {
      throw refuseRequest("nothing was sent: the message to answer is no longer there");
    }
    if (root.thread_ts !== undefined && root.thread_ts !== thread) {
      throw refuseRequest("nothing was sent: answer the first message of a thread, not a reply");
    }
    const names = await this.#namesIn(root, asking);
    const place: Place = { chat: id, name: "", direct: false, me: "", url: undefined };
    const said = toItem(root, place, names)?.data as ChatMessageData | undefined;
    const quote = shortLine(said?.text ?? "");
    return {
      name,
      answers: {
        from: said?.from?.name ?? "a message",
        text: quote.length > MAX_QUOTE ? `${cutText(quote, MAX_QUOTE)}...` : quote,
      },
    };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const cursor = decodeCursor(raw);
    const started = this.#clock.now();
    const now = Math.floor(started / 1000);
    const upto = cursor?.round?.upto ?? slackTimeOf(now);
    const scene = await this.#open(upto, signal);
    const known = cursor !== null && cursor.scope === scene.scope;
    const base: SlackCursor = {
      v: 1,
      scope: scene.scope,
      since: known ? cursor.since : slackTimeOf(now - PAST),
    };
    const at = (known ? cursor.round : undefined) ?? { upto };
    // After a restart, what the last one still owed.
    for (const [chat, since] of Object.entries((known ? cursor.owed : undefined) ?? {})) {
      if (!this.#owed.has(chat)) this.#owed.set(chat, since);
    }
    const work: Work = { scene, items: [], started, signal, requests: 0, steps: 0, at };

    for (const chat of scene.chats) {
      if (work.at.chat !== undefined && chat.id < work.at.chat) continue;
      if (work.at.chat !== chat.id) work.at = { upto, chat: chat.id };
      if (!(await this.#visit(chat, base.since, work))) {
        return {
          items: work.items,
          next: JSON.stringify({ ...base, round: work.at, ...this.#owedPart() }),
          more: true,
        };
      }
      work.steps++;
    }
    const next = { ...base, since: earlier(upto, OVERLAP), ...this.#owedPart() };
    return { items: work.items, next: JSON.stringify(next), more: false };
  }

  /** Who the owner is and which conversations count, once per round. */
  async #open(upto: string, signal: AbortSignal): Promise<Scene> {
    if (this.#scene?.upto === upto) return this.#scene;
    const identity = await this.#client.get(endpoints.identity(), signal);
    const { chats } = await this.#conversations(signal);
    const present = new Set(chats.map((chat) => chat.id));
    for (const id of this.#owed.keys()) if (!present.has(id)) this.#forget(id);
    const scope = createHash("sha256")
      .update(JSON.stringify([identity.team_id, identity.user_id, this.#channels]))
      .digest("base64url")
      .slice(0, 22);
    this.#scene = { upto, identity, chats, scope };
    return this.#scene;
  }

  /** Those that count, by id, and how many selected channels are not among the owner's. */
  async #conversations(signal: AbortSignal): Promise<{ chats: Conversation[]; missing: number }> {
    const all = new Map<string, Conversation>();
    let page: string | undefined;
    do {
      const got: Page<Conversation> = await this.#client.get(endpoints.conversations(page), signal);
      for (const chat of got.items) all.set(chat.id, chat);
      page = got.next ?? undefined;
    } while (page !== undefined);

    const found = new Set<string>();
    const chats = [...all.values()].filter((chat) => {
      if (isDirect(chat)) return true;
      const keys = [channelKey(chat.id), channelKey(chat.name)];
      const chosen = keys.filter((key) => this.#channels.includes(key));
      for (const key of chosen) found.add(key);
      return chosen.length > 0;
    });
    chats.sort((a, b) => (a.id < b.id ? -1 : 1));
    return { chats, missing: this.#channels.length - found.size };
  }

  /** One conversation. False: the call has done enough, or met a failure that the next one will meet first. */
  async #visit(chat: Conversation, usual: string, work: Work): Promise<boolean> {
    const since = this.#owed.get(chat.id) ?? usual;
    try {
      if (!(await this.#read(chat, since, work))) return false;
      this.#forget(chat.id);
      return true;
    } catch (err) {
      work.signal.throwIfAborted();
      if (this.#passOver(chat.id, since, err)) return true;
      if (work.steps > 0 && err instanceof SlackFailure) return false;
      throw err;
    }
  }

  /** One conversation must not hold up the rest forever. */
  #passOver(chat: string, since: string, err: unknown): boolean {
    if (!(err instanceof SlackFailure) || err.status !== "error") return false;
    if (err.code !== null && NOT_THERE.has(err.code)) {
      this.#forget(chat);
      return true;
    }
    // Without a word from Slack it is the connection, and a permission is missing for all.
    if (err.code === "missing_scope" || (err.code === null && err.httpStatus !== 200)) return false;
    const failures = (this.#failures.get(chat) ?? 0) + 1;
    this.#failures.set(chat, failures);
    if (failures < MAX_TRIES) return false;
    this.#owed.set(chat, since);
    return true;
  }

  #owedPart(): Pick<SlackCursor, "owed"> {
    if (this.#owed.size === 0) return {};
    return { owed: Object.fromEntries([...this.#owed].slice(0, MAX_OWED)) };
  }

  #forget(chat: string): void {
    this.#failures.delete(chat);
    this.#owed.delete(chat);
  }

  async #read(chat: Conversation, since: string, work: Work): Promise<boolean> {
    const from = earlier(since, LOOK_BACK);
    for (;;) {
      if (this.#enough(work)) return false;
      if (work.at.done !== undefined && work.at.reply !== undefined) {
        if (!(await this.#thread(chat, work.at.done, work.at.reply, work))) return false;
      }
      const { page, done, again } = work.at;
      let got: Page<Message>;
      try {
        const opts = { after: from, ...(page === undefined ? {} : { page }) };
        got = await this.#get(endpoints.history(chat.id, opts), work);
      } catch (err) {
        const lost = err instanceof SlackFailure && err.code === "invalid_cursor";
        if (!lost || page === undefined || again) throw err;
        work.at = { upto: work.at.upto, chat: chat.id, again: true };
        continue;
      }
      const messages = [...got.items].sort((a, b) => (isAfter(a.ts, b.ts) ? -1 : 1));
      for (const message of messages) {
        if (done !== undefined && !isAfter(done, message.ts)) continue;
        if (this.#enough(work)) return false;
        const edited = message.edited !== undefined && isAfter(message.edited.ts, since);
        // When something was deleted is not said, so that is told every time.
        if (isAfter(message.ts, since) || edited || isDeleted(message)) {
          await this.#hand(message, chat, work);
        }
        work.at = { ...work.at, done: message.ts };
        work.steps++;
        if (!hasReplyAfter(message, since)) continue;
        work.at = { ...work.at, reply: since };
        if (!(await this.#thread(chat, message.ts, since, work))) return false;
      }
      if (got.next === null) return true;
      const { upto } = work.at;
      work.at = { upto, chat: chat.id, page: got.next, ...(again ? { again } : {}) };
      work.steps++;
    }
  }

  /** The replies after `last`, oldest first. */
  async #thread(chat: Conversation, root: string, last: string, work: Work): Promise<boolean> {
    let page: string | undefined;
    do {
      if (this.#enough(work)) return false;
      const opts = { after: last, ...(page === undefined ? {} : { page }) };
      let got: Page<Message>;
      try {
        got = await this.#get(endpoints.replies(chat.id, root, opts), work);
      } catch (err) {
        if (!(err instanceof SlackFailure && err.code === "thread_not_found")) throw err;
        break;
      }
      const replies = [...got.items].sort((a, b) => (isAfter(a.ts, b.ts) ? 1 : -1));
      for (const reply of replies) {
        // The message that began the thread comes along each time.
        if (reply.ts === root || !isAfter(reply.ts, work.at.reply ?? last)) continue;
        if (this.#enough(work)) return false;
        await this.#hand(reply, chat, work);
        work.at = { ...work.at, reply: reply.ts };
        work.steps++;
      }
      page = got.next ?? undefined;
    } while (page !== undefined);
    const { reply: _, ...rest } = work.at;
    work.at = rest;
    return true;
  }

  async #hand(message: Message, chat: Conversation, work: Work): Promise<void> {
    if (isDeleted(message)) {
      work.items.push(goneItem(chat.id, message.ts));
      return;
    }
    if (!isSpoken(message)) return;
    const names = await this.#namesIn(message, work);
    const { identity } = work.scene;
    const place: Place = {
      chat: chat.id,
      name: await this.#title(chat, work),
      direct: isDirect(chat),
      me: identity.user_id,
      url: identity.url,
    };
    const item = toItem(message, place, names);
    if (item !== null) work.items.push(item);
  }

  async #namesIn(message: Message, work: Asking): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const id of peopleIn(message)) names.set(id, await this.#name(id, work));
    return names;
  }

  async #title(chat: Conversation, work: Asking): Promise<string> {
    if (chat.is_im) return chat.user === undefined ? "" : this.#name(chat.user, work);
    // Slack names a group after its members: mpdm-ann--bob--cy-1
    const group = /^mpdm-(.+)-\d+$/.exec(chat.name)?.[1];
    return group === undefined ? chat.name : group.split("--").join(", ");
  }

  /** A person's name, or the id when Slack does not give one. */
  async #name(id: string, work: Asking): Promise<string> {
    const known = this.#names.get(id);
    if (known && known.until > this.#clock.now()) return known.name;
    let name = "";
    if (/^[UW][A-Z0-9]{2,30}$/.test(id)) {
      try {
        const { name: account, profile } = await this.#get(endpoints.user(id), work);
        name =
          [profile.display_name, profile.real_name, account].map(shortLine).find(Boolean) ?? "";
      } catch (err) {
        // A person Slack will not show must not cost their messages.
        const refused = err instanceof SlackFailure && err.status === "error" && err.code !== null;
        if (!refused || err.code === "missing_scope") throw err;
      }
    }
    this.#names.set(id, { name: name || id, until: this.#clock.now() + NAME_LASTS_MS });
    return name || id;
  }

  #get<T>(endpoint: Endpoint<T>, work: Asking): Promise<T> {
    work.requests++;
    return this.#client.get(endpoint, work.signal);
  }

  #enough(work: Work): boolean {
    if (work.steps === 0) return false;
    if (work.requests >= MAX_REQUESTS || work.items.length >= MAX_ITEMS) return true;
    return this.#clock.now() - work.started >= ENOUGH_MS;
  }
}

const isDirect = (chat: Conversation): boolean => chat.is_im || chat.is_mpim;
const channelKey = (channel: string): string => channel.trim().replace(/^#/, "").toLowerCase();
const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

const slackTimeOf = (seconds: number): string => `${Math.max(0, seconds)}.000000`;
const earlier = (ts: string, seconds: number): string =>
  slackTimeOf(Number(ts.split(".")[0]) - seconds);
/** As text: a number would lose digits. */
const isAfter = (a: string, b: string): boolean => a.padStart(19, "0") > b.padStart(19, "0");

function hasReplyAfter({ ts, thread_ts, reply_count, latest_reply }: Message, since: string) {
  if (thread_ts !== undefined && thread_ts !== ts) return false;
  if (latest_reply !== undefined) return isAfter(latest_reply, since);
  return (reply_count ?? 0) > 0;
}
