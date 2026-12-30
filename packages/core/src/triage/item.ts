import type {
  DescribedKind,
  ItemDescription,
  RawItem,
  TriageNote,
  TriageSignal,
} from "../connectors/connector.ts";
import { dueDate } from "./deadline.ts";

/**
 * One matter that may wait on the owner (F4), made from what a connector
 * brought in. Nothing here ranks or judges: it holds the facts ranking needs.
 * Everything in it came from outside and is untrusted. Design: DECISIONS.md
 * "What a triage item is (M5-T03, part 1a)".
 */
export interface TriageItem {
  /** `<connector id>/<source id>` of the item it was made from. */
  readonly id: string;
  /** `<connector id>/<key>`: the same for everything in one conversation. */
  readonly thread: string;
  readonly kind: DescribedKind;
  readonly title: string;
  readonly sender?: { readonly name: string; readonly id?: string | undefined };
  /** The owner wrote it. It asks nothing, but it can answer what came before. */
  readonly from_me: boolean;
  /** When it happened. */
  readonly at?: string;
  /** The question, in the sender's own words. */
  readonly ask?: string;
  /** A date, or a moment with its offset. */
  readonly deadline?: string;
  /** The sender's words the deadline was read from, when it was. */
  readonly due?: string;
  readonly signals: readonly TriageSignal[];
  /** Where a reply would be drafted. */
  readonly reply?: { readonly connector: string; readonly type: string; readonly target: string };
  /** The page it is about, and those its text points to: only for comparing (`pageOf`). */
  readonly page?: string;
  readonly links?: readonly string[];
  /** The items it rests on, this one first. */
  readonly evidence: readonly TriageEvidence[];
  /** What packs found about it (`addFindings`), the weightiest first. */
  readonly found?: readonly {
    readonly provider: string;
    readonly text: string;
    readonly points: number;
  }[];
  /** The same matter in other places, whole, newest first (`joinSources`). */
  readonly also?: readonly TriageItem[];
}

export interface TriageEvidence {
  /** `<connector id>/<source id>`, as Ask cites it. */
  readonly id: string;
  readonly provider: string;
  readonly title: string;
  readonly link?: string;
}

/** What this needs of `ConnectorHost`. */
export interface TriageHost {
  describing(): readonly { id: string; provider: string }[];
  describe(connectorId: string, item: RawItem): ItemDescription | null;
  triage(connectorId: string, item: RawItem): TriageNote | null;
}

/**
 * An item as triage sees it, or null when it asks nothing of anybody: a
 * document, a meeting already answered, mail filed away. Pure: the same item
 * gives the same answer, whatever the time. `zone` is the owner's time zone
 * (an IANA name): "by Friday 5pm" is read in it.
 */
export function triageItemOf(
  host: TriageHost,
  connectorId: string,
  item: RawItem,
  { zone }: { readonly zone: string },
): TriageItem | null {
  const provider = host.describing().find((c) => c.id === connectorId)?.provider;
  if (provider === undefined) return null;
  const note = host.triage(connectorId, item);
  const described = note === null ? null : host.describe(connectorId, item);
  if (note === null || described === null) return null;
  const id = `${connectorId}/${item.source_id}`;
  const { kind, title, link, reply } = described;
  const from_me = note.from_me === true;
  // Without the message's own date, "Friday" could be any.
  const read =
    note.deadline === undefined && note.due !== undefined && item.occurred_at !== undefined
      ? dueDate(note.due, item.occurred_at, zone)
      : undefined;
  const deadline = note.deadline ?? read;
  return {
    id,
    thread: `${connectorId}/${note.thread}`,
    kind,
    title,
    from_me,
    ...(note.sender === undefined ? {} : { sender: note.sender }),
    ...(item.occurred_at === undefined ? {} : { at: item.occurred_at }),
    ...(note.ask === undefined ? {} : { ask: note.ask }),
    ...(deadline === undefined ? {} : { deadline }),
    ...(read === undefined || note.due === undefined ? {} : { due: note.due }),
    signals: note.signals,
    ...(reply === undefined || from_me ? {} : { reply: { connector: connectorId, ...reply } }),
    ...(note.page === undefined ? {} : { page: note.page }),
    ...(note.links === undefined || from_me ? {} : { links: note.links }),
    evidence: [{ id, provider, title, ...(link === undefined ? {} : { link }) }],
  };
}
