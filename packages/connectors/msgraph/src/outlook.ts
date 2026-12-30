import {
  composeMail,
  describeMail,
  type Envelope,
  envelopeOf,
  REPLY,
  type ReplyToSend,
  readReply,
  replyPreview,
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
  type RawItem,
  refuseRequest,
  SnapshotStore,
  systemClock,
  type TriageNote,
} from "@deskos/core";
import { type GraphClient, GraphFailure } from "./client.ts";
import { endpoints, writes } from "./endpoints.ts";
import { goneItem, type Places, readMessage, toItem } from "./outlook-message.ts";
import {
  decodeCursor,
  FOLLOWED,
  type Followed,
  type OutlookState,
  stateSchema,
} from "./outlook-state.ts";
import type { DeltaPage, GraphAttachment, GraphMessage } from "./schemas.ts";

/** What this connector can do once the owner turns it on, for `act_types` in the config. */
export const OUTLOOK_MAIL_ACT_TYPES = [REPLY] as const;
const OUTLOOK = { name: "Outlook", isId: (id: string) => /^[\w+/=-]{1,500}$/.test(id) };

/** The first listing goes back this far. */
const PAST_MS = 30 * 86_400_000;
/** Pages and messages one call reads. */
const MAX_STEPS = 25;
/** A call starts on nothing further after this long. The host allows 60 s. */
const ENOUGH_MS = 15_000;
/** Failures of one message in a row before it is passed over. */
const MAX_TRIES = 3;

export interface OutlookConnectorOptions {
  id: string;
  client: GraphClient;
  /** A folder of this connector's own, for what it remembers between calls. */
  stateDir: string;
  clock?: Clock;
}

interface Folders extends Places {
  /** Mail in one of these counts as deleted. */
  readonly discarded: ReadonlySet<string>;
  readonly followed: readonly Followed[];
}

/**
 * Outlook mail: the last 30 days once, then what changed, folder by folder.
 * Graph's lists of changes only say which messages to look at; each is then
 * read by itself. Design: DECISIONS.md "Reading Outlook mail (M4-T04, part 2)".
 * Acts: "Outlook replies (M4-T06, part 6)".
 */
export class OutlookConnector implements Connector {
  readonly id: string;
  readonly kind = "email";
  readonly provider = "microsoft";
  readonly capabilities = ["read", "draft", "act"] as const;
  readonly #client: GraphClient;
  readonly #snapshots: SnapshotStore<typeof stateSchema>;
  readonly #clock: Clock;
  #folders: Folders | null = null;
  /** Messages whose answer could not be read. For `health`. */
  readonly #unreadable = new Set<string>();
  /** Failed reads in a row, by message. */
  readonly #failures = new Map<string, number>();
  /** Folders whose listing could not be finished. */
  readonly #stoppedShort = new Set<Followed>();

  constructor(opts: OutlookConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#snapshots = new SnapshotStore(opts.stateDir, stateSchema);
    this.#clock = opts.clock ?? systemClock;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). A reply answers the message by its id. */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "email.message"
      ? describeMail(item, { provider: "Outlook", replies: true })
      : null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return item.kind === "email.message" ? triageMail(item) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.mailFolder("inbox"), signal);
    const notes = [
      this.#unreadable.size > 0 &&
        `messages DeskOS could not read or not in full: ${this.#unreadable.size}`,
      this.#stoppedShort.size > 0 &&
        `folders that could not be listed to the end: ${[...this.#stoppedShort].join(", ")}`,
    ].filter((note) => note !== false);
    return notes.length > 0 ? { status: "degraded", message: notes.join("; ") } : { status: "ok" };
  }

  /** Only reads from Outlook: the owner is shown who gets the reply and what it answers. */
  async draft(req: DraftRequest, signal: AbortSignal): Promise<Draft> {
    const reply = readReply(req, OUTLOOK);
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
    const reply = readReply(req, OUTLOOK);
    if (reply.to === undefined) {
      throw refuseRequest("nothing was sent: the approval does not say who gets the reply");
    }
    const envelope = await this.#envelope(reply, signal);
    const mail = composeMail({
      ...envelope,
      text: reply.text,
      date: new Date(this.#clock.now()),
    });
    await this.#client.post(writes.sendMail(mail), signal);
    // Microsoft does not say which message it became.
    return {};
  }

  /** Without the owner's address: reading it would take a permission of its own. */
  async #envelope(reply: ReplyToSend, signal: AbortSignal): Promise<Envelope> {
    const folders = await this.#findFolders(signal);
    const message = await this.#client.get(endpoints.message(reply.id), signal).catch((err) => {
      // 400: an id this mailbox never had.
      if (answered(err, 404) || answered(err, 400)) return null;
      throw err;
    });
    const isThere =
      message !== null && !message.isDraft && !folders.discarded.has(message.parentFolderId ?? "");
    return envelopeOf(reply, isThere ? readMessage(message, [], folders) : null);
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const started = this.#clock.now();
    // From the start: maybe with another account, whose folders have other ids.
    if (raw === null) this.#folders = null;
    const folders = await this.#findFolders(signal);
    const seen = decodeCursor(raw);
    // Without its file a cursor says nothing. Starting over repeats messages, which ingestion allows.
    const loaded = seen === null ? null : await this.#snapshots.load(seen);
    const state: OutlookState = loaded ?? { v: 1, links: {}, todo: [], again: false, left: [] };
    const isDone = () => state.left.length === 0 && state.todo.length === 0;
    if (isDone()) state.todo = [...folders.followed];

    const items: RawItem[] = [];
    for (let steps = 0; !isDone() && steps < MAX_STEPS; steps++) {
      if (steps > 0 && this.#clock.now() - started >= ENOUGH_MS) break;
      try {
        const [id] = state.left;
        if (id === undefined) await this.#readPage(state, signal);
        else {
          const item = await this.#read(id, folders, signal);
          if (item) items.push(item);
          state.left.shift();
        }
      } catch (err) {
        signal.throwIfAborted();
        // What is there is handed over. The next call meets the failure first.
        if (steps === 0) throw err;
        break;
      }
    }
    signal.throwIfAborted();
    const next = await this.#snapshots.save(state, loaded === null ? null : seen);
    return { items, next: JSON.stringify({ v: 1, seen: next }), more: !isDone() };
  }

  /** One page of the current folder: which messages to look at, and where to go on. */
  async #readPage(state: OutlookState, signal: AbortSignal): Promise<void> {
    const folder = state.todo[0] as Followed;
    const link = state.links[folder];
    let page: DeltaPage<{ id: string }>;
    try {
      page = await this.#client.get(
        link === undefined
          ? endpoints.messages(folder, Math.max(0, this.#clock.now() - PAST_MS))
          : endpoints.moreMessages(link),
        signal,
      );
    } catch (err) {
      if (link === undefined || !(err instanceof GraphFailure && err.linkEnded)) throw err;
      delete state.links[folder];
      if (state.again) {
        // Twice in a round: the other folders matter more. The next round lists this one again.
        this.#stoppedShort.add(folder);
        state.todo.shift();
      }
      state.again = !state.again;
      return;
    }
    // Graph can name a message more than once.
    state.left = [...new Set(page.items.map((m) => m.id))];
    state.links[folder] = page.next ?? page.delta;
    if (page.delta !== undefined) {
      this.#stoppedShort.delete(folder);
      state.todo.shift();
      state.again = false;
    }
  }

  /** Counts a failure of `key`. True when it has failed too often to try again. */
  #failedTooOften(key: string, err: unknown): boolean {
    if (!isMessageFault(err)) return false;
    const failures = (this.#failures.get(key) ?? 0) + 1;
    if (failures < MAX_TRIES) {
      this.#failures.set(key, failures);
      return false;
    }
    this.#failures.delete(key);
    return true;
  }

  /** One message as it is now, wherever it is. Null: nothing to hand over. */
  async #read(id: string, folders: Folders, signal: AbortSignal): Promise<RawItem | null> {
    let message: GraphMessage;
    let attachments: GraphAttachment[] = [];
    try {
      message = await this.#client.get(endpoints.message(id), signal);
      this.#unreadable.delete(id);
      this.#failures.delete(id);
    } catch (err) {
      if (answered(err, 404)) {
        this.#unreadable.delete(id);
        this.#failures.delete(id);
        return goneItem(id);
      }
      // Too large, or not in a shape DeskOS knows, or failing again and again.
      // One message must not hold up the rest.
      if (!answered(err, 200) && !this.#failedTooOften(id, err)) throw err;
      this.#unreadable.add(id);
      return null;
    }
    if (folders.discarded.has(message.parentFolderId ?? "")) return goneItem(id);
    // A draft changes with every pause in typing, and nobody has sent it.
    if (message.isDraft) return null;
    if (message.hasAttachments) {
      try {
        attachments = await this.#client.get(endpoints.attachments(id), signal);
      } catch (err) {
        if (answered(err, 404)) return goneItem(id);
        // What the message says is worth having without the names of its files.
        if (!answered(err, 200) && !this.#failedTooOften(`${id}/attachments`, err)) throw err;
        this.#unreadable.add(id);
      }
    }
    // The id that was asked for, so an item's id never depends on the answer.
    return toItem({ ...message, id }, attachments, folders);
  }

  /** Asked for once: a folder's id stays the same. */
  async #findFolders(signal: AbortSignal): Promise<Folders> {
    if (this.#folders) return this.#folders;
    const find = async (name: string) =>
      (await this.#client.get(endpoints.mailFolder(name), signal)).id;
    /** Not every mailbox has these. */
    const look = async (name: string) => {
      try {
        return await find(name);
      } catch (err) {
        if (answered(err, 404) || answered(err, 400)) return null;
        throw err;
      }
    };
    const inbox = await find("inbox");
    const sent = await find("sentitems");
    const discarded = [
      await find("deleteditems"),
      await find("junkemail"),
      // Where mail goes that is deleted for good, until Microsoft clears it.
      await look("recoverableitemsdeletions"),
    ].filter((id) => id !== null);
    const hasArchive = (await look("archive")) !== null;
    this.#folders = {
      inbox,
      sent,
      discarded: new Set(discarded),
      followed: FOLLOWED.filter((name) => name !== "archive" || hasArchive),
    };
    return this.#folders;
  }
}

/** Microsoft answered, with this HTTP status. */
/** An answer about the message itself, not the account, the limits, or the network. */
const isMessageFault = (err: unknown): boolean =>
  err instanceof GraphFailure &&
  err.status === "error" &&
  err.httpStatus !== null &&
  (err.httpStatus >= 500 || err.httpStatus === 400);

const answered = (err: unknown, status: number): boolean =>
  err instanceof GraphFailure && err.httpStatus === status;
