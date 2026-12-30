import {
  composeMail,
  describeMail,
  type Envelope,
  envelopeOf,
  REPLY,
  type ReplyToSend,
  readReply,
  replyPreview,
  sourceId,
  triageMail,
} from "@deskos/connector-mail";
import {
  type ActRequest,
  type ActResult,
  type Approval,
  type Clock,
  type Connector,
  type Draft,
  type DraftRequest,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type Listing,
  type RawItem,
  refuseRequest,
  systemClock,
  type TriageNote,
} from "@deskos/core";
import { isPageToken } from "./calendar-cursor.ts";
import { type GoogleClient, GoogleFailure } from "./client.ts";
import { endpoints, MESSAGES_PER_PAGE, writes } from "./endpoints.ts";
import { decodeCursor, type GmailCursor } from "./gmail-cursor.ts";
import { goneItem, readMessage, toItem } from "./gmail-message.ts";
import { after, answered } from "./resume.ts";
import { type HistoryPage, type HistoryRecord, type MessagePage, messageId } from "./schemas.ts";

/** Reading mail. `gmail.metadata` would leave out what messages say. */
export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"] as const;

/** What sending takes on top. It allows nothing but sending. Asked for only when the config turns it on. */
export const GMAIL_WRITE_SCOPES = ["https://www.googleapis.com/auth/gmail.send"] as const;

/** What this connector can do once the owner turns it on, for `act_types` in the config. */
export const GMAIL_ACT_TYPES = [REPLY] as const;
const GMAIL = { name: "Gmail", isId: (id: string) => messageId.safeParse(id).success };

/** The first listing goes back this far, in seconds. */
const PAST = 30 * 86_400;
/** A call starts on no further message after this long. The host allows 60 s. */
const ENOUGH_MS = 15_000;
/** Empty pages of changes to walk past before giving up. */
const MAX_EMPTY_PAGES = 10;
/** Failures of one message in a row before it is passed over. */
const MAX_TRIES = 3;
/** Left out at either end of a listing's window, for clocks that disagree. */
const MARGIN = 3600;

export interface GmailConnectorOptions {
  id: string;
  client: GoogleClient;
  clock?: Clock;
}

type MailListing = NonNullable<GmailCursor["list"]>;

/** What one call may still do, and what it has so far. */
interface Work {
  readonly items: RawItem[];
  readonly started: number;
  requests: number;
}

/**
 * Gmail: the last 30 days once, then what changed, by the mailbox's history.
 * Every message takes a request of its own, so a call reads at most 25.
 * Design: DECISIONS.md "Reading Gmail (M4-T02, part 3a)". Acts: "Gmail replies
 * (M4-T06, part 5)".
 */
export class GmailConnector implements Connector {
  readonly id: string;
  readonly kind = "email";
  readonly provider = "google";
  readonly capabilities = ["read", "draft", "act"] as const;
  readonly #client: GoogleClient;
  readonly #clock: Clock;
  /** Messages whose answer could not be read. For `health`. */
  readonly #unreadable = new Set<string>();
  /** Failed reads in a row, by message. */
  readonly #failures = new Map<string, number>();
  /** The first listing could not be finished. */
  #stoppedShort = false;

  constructor(opts: GmailConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#clock = opts.clock ?? systemClock;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). A reply answers the message by its id. */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "email.message"
      ? describeMail(item, { provider: "Gmail", replies: true })
      : null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return item.kind === "email.message" ? triageMail(item) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.mailbox(), signal);
    const count = this.#unreadable.size;
    if (count === 0 && this.#stoppedShort) {
      return {
        status: "degraded",
        message: "some mail from before connecting could not be listed",
      };
    }
    if (count === 0) return { status: "ok" };
    return {
      status: "degraded",
      message: `left out ${count} ${count === 1 ? "message" : "messages"} DeskOS could not read`,
    };
  }

  /** Only reads from Gmail: the owner is shown who gets the reply and what it answers. */
  async draft(req: DraftRequest, signal: AbortSignal): Promise<Draft> {
    const reply = readReply(req, GMAIL);
    const envelope = await this.#envelope(reply, signal);
    return {
      type: req.type,
      target: req.target,
      preview: replyPreview(reply, envelope),
      params: { text: reply.text, to: [...envelope.to] },
    };
  }

  /** Works all of it out again, and sends only to the addresses the owner approved. */
  async act(req: ActRequest, _approval: Approval, signal: AbortSignal): Promise<ActResult> {
    const reply = readReply(req, GMAIL);
    if (reply.to === undefined) {
      throw refuseRequest("nothing was sent: the approval does not say who gets the reply");
    }
    const envelope = await this.#envelope(reply, signal);
    const mail = composeMail({
      ...envelope,
      text: reply.text,
      date: new Date(this.#clock.now()),
    });
    const sent = await this.#client.post(writes.sendMail(mail, envelope.answers.thread_id), signal);
    return sent === null ? {} : { ref: sourceId(sent.id) };
  }

  async #envelope(reply: ReplyToSend, signal: AbortSignal): Promise<Envelope> {
    const { emailAddress } = await this.#client.get(endpoints.mailAccount(), signal);
    const message = await this.#client.get(endpoints.message(reply.id), signal).catch((err) => {
      // 400: an id this mailbox never had.
      if (answered(err, 404) || answered(err, 400)) return null;
      throw err;
    });
    return envelopeOf(reply, message && readMessage(message), emailAddress);
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const cursor = decodeCursor(raw);
    if (cursor?.list) return this.#list(cursor, cursor.list, signal);
    if (cursor) {
      try {
        return await this.#changes(cursor, signal);
      } catch (err) {
        // Google keeps a mailbox's history for about a week.
        if (!answered(err, 404)) throw err;
      }
    }
    return this.#start({}, signal);
  }

  async #start(opts: { again?: true }, signal: AbortSignal): Promise<FetchPage> {
    // Asked for before listing, so what arrives meanwhile shows up as a change.
    const { historyId } = await this.#client.get(endpoints.mailbox(), signal);
    const from = Math.max(0, Math.floor(this.#clock.now() / 1000) - PAST);
    this.#stoppedShort = false;
    return this.#list({ v: 1, h: historyId }, { from, ...opts }, signal);
  }

  /** One page of the first listing. */
  async #list(cursor: GmailCursor, list: MailListing, signal: AbortSignal): Promise<FetchPage> {
    let got: MessagePage;
    try {
      got = await this.#client.get(endpoints.messages(list.from, list.page), signal);
    } catch (err) {
      // A page token Google no longer takes. Twice: new mail matters more than the rest of the old.
      if (list.page === undefined || !answered(err, 400)) throw err;
      if (!list.again) return this.#start({ again: true }, signal);
      this.#stoppedShort = true;
      return { items: [], next: JSON.stringify({ v: 1, h: cursor.h }), more: true };
    }
    const next = got.nextPageToken;
    if (next !== undefined && !isPageToken(next)) {
      throw new GoogleFailure("error", "Google sent no usable page token", { httpStatus: 200 });
    }
    const work = this.#begin();
    const first = list.page === undefined;
    let { done } = cursor;
    for (const id of after(
      got.messages.map((m) => m.id),
      done,
    )) {
      const read = await this.#read(id, work, signal);
      if (read === "stop") {
        const at = { v: 1 as const, h: cursor.h, list, done };
        return pageOf(work, at, true, listingOf(list, first, false));
      }
      if (read === "unreadable") list = { ...list, short: true };
      if (typeof read === "object") work.items.push(read);
      done = id;
    }
    if (next === undefined) {
      return pageOf(work, { v: 1, h: cursor.h }, true, listingOf(list, first, !list.short));
    }
    const at = { v: 1 as const, h: cursor.h, list: { ...list, page: next } };
    return pageOf(work, at, true, listingOf(list, first, false));
  }

  /** What changed after `cursor.h`. Each message comes as it is now, once per call. */
  async #changes(cursor: GmailCursor, signal: AbortSignal): Promise<FetchPage> {
    const got = await this.#history(cursor.h, signal);
    const deleted = new Set(got.history.flatMap((r) => r.messagesDeleted.map((d) => d.message.id)));
    const handled = new Set<string>();
    const work = this.#begin();
    let { h, done } = cursor;
    for (const record of got.history) {
      for (const id of after(messagesOf(record), done)) {
        if (!handled.has(id)) {
          const read = deleted.has(id) ? "gone" : await this.#read(id, work, signal);
          if (read === "stop") return pageOf(work, { v: 1, h, done }, true);
          if (read === "gone") work.items.push(goneItem(id));
          else if (typeof read === "object") work.items.push(read);
          handled.add(id);
        }
        done = id;
      }
      // Any record's id works as the place to go on from, so no page tokens are kept.
      h = record.id;
      done = undefined;
    }
    // Moving on in a quiet mailbox keeps the place from getting too old.
    if (got.history.length === 0) h = got.historyId;
    return pageOf(work, { v: 1, h }, got.nextPageToken !== undefined);
  }

  /** The first page of changes that has any, or the last page. */
  async #history(start: string, signal: AbortSignal): Promise<HistoryPage> {
    let page: string | undefined;
    for (let i = 0; i < MAX_EMPTY_PAGES; i++) {
      const got = await this.#client.get(endpoints.mailChanges(start, page), signal);
      page = got.nextPageToken;
      if (got.history.length > 0 || page === undefined) return got;
    }
    throw new GoogleFailure("error", "Google sent only empty pages of changes");
  }

  #begin(): Work {
    return { items: [], started: this.#clock.now(), requests: 0 };
  }

  /**
   * One message as it is now. "gone": deleted, in the trash, or spam. "skip":
   * nothing to hand over. "unreadable": passed over, Gmail still has it. "stop":
   * this call has done enough, or met a failure that the next call will meet first.
   */
  async #read(
    id: string,
    work: Work,
    signal: AbortSignal,
  ): Promise<RawItem | "gone" | "skip" | "unreadable" | "stop"> {
    const enough =
      work.requests >= MESSAGES_PER_PAGE || this.#clock.now() - work.started >= ENOUGH_MS;
    if (work.requests > 0 && enough) return "stop";
    try {
      const message = await this.#client.get(endpoints.message(id), signal);
      this.#unreadable.delete(id);
      this.#failures.delete(id);
      work.requests++;
      const labels = new Set(message.labelIds);
      if (labels.has("TRASH") || labels.has("SPAM")) return "gone";
      // A draft changes with every pause in typing, and nobody has sent it.
      if (labels.has("DRAFT") || labels.has("CHAT")) return "skip";
      return toItem(message);
    } catch (err) {
      signal.throwIfAborted();
      if (answered(err, 404)) {
        work.requests++;
        this.#unreadable.delete(id);
        return "gone";
      }
      // Too large, or not in a shape DeskOS knows. One message must not hold up the rest.
      if (answered(err, 200)) {
        work.requests++;
        this.#unreadable.add(id);
        return "unreadable";
      }
      // Google failing on this one message, again and again, must not hold up the rest for good.
      if (isMessageFault(err)) {
        const failures = (this.#failures.get(id) ?? 0) + 1;
        this.#failures.set(id, failures);
        if (failures >= MAX_TRIES) {
          work.requests++;
          this.#failures.delete(id);
          this.#unreadable.add(id);
          return "unreadable";
        }
      }
      if (work.requests > 0) return "stop";
      throw err;
    }
  }
}

/** An answer about the message itself, not the account, the limits, or the network. */
const isMessageFault = (err: unknown): boolean =>
  err instanceof GoogleFailure &&
  err.status === "error" &&
  err.httpStatus !== null &&
  (err.httpStatus >= 500 || err.httpStatus === 400);

function messagesOf(record: HistoryRecord): string[] {
  const { messagesAdded, messagesDeleted, labelsAdded, labelsRemoved } = record;
  const all = [...messagesAdded, ...messagesDeleted, ...labelsAdded, ...labelsRemoved];
  return [...new Set(all.map((c) => c.message.id))];
}

const pageOf = (work: Work, cursor: GmailCursor, more: boolean, listing?: Listing): FetchPage => ({
  items: work.items,
  ...(listing ? { listings: [listing] } : {}),
  next: JSON.stringify(cursor),
  more,
});

/**
 * The listing names every message received in its window that is not in the
 * trash or spam. It ends where it began: what arrived since comes as a change.
 */
function listingOf(list: MailListing, first: boolean, last: boolean): Listing {
  return {
    prefix: sourceId(""),
    mark: String(list.from),
    first,
    last,
    from: new Date((list.from + MARGIN) * 1000).toISOString(),
    to: new Date((list.from + PAST - MARGIN) * 1000).toISOString(),
  };
}
