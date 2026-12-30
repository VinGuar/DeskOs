import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { RawItem } from "../connectors/connector.ts";
import { defineExtensionPoint } from "../packs/extension-points.ts";
import { redactSecrets } from "../redact/secrets.ts";
import { answerInTime } from "../util/answer-in-time.ts";
import { cutText, oneLine } from "../util/text.ts";
import type { TriageHost, TriageItem } from "./item.ts";
import { pageOf } from "./links.ts";

/**
 * What packs add to triage (SPEC 3.4, F4): something the owner should see to
 * that no message says. Design: DECISIONS.md "Signals from packs (M5-T04,
 * part 4)".
 */

/** What a pack found about one synced item. */
export interface TriageFinding {
  /** The synced item the matter is about. */
  connector: string;
  source_id: string;
  /** Its page at the source, from the source's own fields: what else is about it goes with it. */
  page?: string;
  /** What is the case, for the owner to read as the reason. One line. */
  text: string;
  /** 0 to `MAX_FOUND_POINTS`. They order within a priority, never across. */
  points: number;
  /** Since when. */
  at?: string;
}

export interface TriageSignalProvider {
  /** Names it when it fails. */
  readonly label: string;
  /**
   * All that holds now. Asked at every read of the list, so it should keep what
   * it knows. May rest on synced items only: nothing else makes the list read
   * again.
   */
  find(signal: AbortSignal): Promise<readonly TriageFinding[]>;
}

export const triageSignalPoint = defineExtensionPoint(
  "triage-signal",
  z.custom<TriageSignalProvider>(
    (v) =>
      typeof v === "object" &&
      v !== null &&
      typeof (v as TriageSignalProvider).label === "string" &&
      (v as TriageSignalProvider).label.length > 0 &&
      typeof (v as TriageSignalProvider).find === "function",
    { message: "a triage signal provider needs a label and find" },
  ),
);

/** For one item, all findings together: as much as a question weighs. */
export const MAX_FOUND_POINTS = 20;
const MAX_FOUND_PER_ITEM = 3;
const MAX_FINDINGS_PER_PROVIDER = 100;
const MAX_FOUND_CHARS = 200;
const DEFAULT_TIMEOUT_MS = 5000;

const findingSchema = z.object({
  connector: z.string().min(1),
  source_id: z.string().min(1),
  page: z.string().optional(),
  text: z.string(),
  points: z.number().int().min(0).max(MAX_FOUND_POINTS),
  at: z.iso.datetime({ offset: true }).optional(),
});

/** Checked, with the id of the contribution it comes from. */
export interface GatheredFinding extends TriageFinding {
  readonly provider: string;
}

export interface GatherFindingsOptions {
  /** Ids are unique: `<pack>.<id>`. */
  providers: readonly { id: string; provider: TriageSignalProvider }[];
  timeoutMs?: number;
  clock?: Clock;
  onError?: (err: unknown) => void;
}

/** One that fails or takes too long is left out: the list is there without it. */
export async function gatherFindings(opts: GatherFindingsOptions): Promise<GatheredFinding[]> {
  const { providers, timeoutMs = DEFAULT_TIMEOUT_MS, clock, onError = () => {} } = opts;
  const answers = await Promise.all(
    providers.map(async ({ id, provider }) => {
      try {
        const given = await answerInTime((signal) => provider.find(signal), {
          label: provider.label,
          timeoutMs,
          ...(clock ? { clock } : {}),
        });
        return checked(id, given, onError);
      } catch (err) {
        onError(err);
        return [];
      }
    }),
  );
  return answers.flat();
}

function checked(id: string, given: unknown, report: (err: unknown) => void): GatheredFinding[] {
  if (!Array.isArray(given)) throw new Error(`triage signal ${id} did not give a list`);
  const out: GatheredFinding[] = [];
  let malformed = 0;
  for (const raw of given) {
    if (out.length >= MAX_FINDINGS_PER_PROVIDER) break;
    const parsed = findingSchema.safeParse(raw);
    // Names in it may come from outside.
    const text = parsed.success
      ? cutText(redactSecrets(oneLine(parsed.data.text)).text, MAX_FOUND_CHARS)
      : "";
    if (!parsed.success || text === "") {
      malformed++;
      continue;
    }
    const { connector, source_id, points, page, at } = parsed.data;
    out.push({
      provider: id,
      connector,
      source_id,
      text,
      points,
      ...(page === undefined ? {} : { page }),
      ...(at === undefined ? {} : { at }),
    });
  }
  if (malformed > 0) report(new Error(`triage signal ${id} gave ${malformed} malformed findings`));
  return out;
}

/**
 * Puts each finding on the item that is about the same thing, or on a new one
 * when nothing about it waits. Takes what `foldThreads` gives, before
 * `joinSources`, so that messages about it are joined to it. Of an item that
 * waits already only `found` changes. `make` gives the new one, or null when
 * the synced item is not there any more. The order of the input does not matter.
 */
export async function addFindings(
  items: readonly TriageItem[],
  findings: readonly GatheredFinding[],
  make: (finding: GatheredFinding) => Promise<TriageItem | null>,
): Promise<TriageItem[]> {
  if (findings.length === 0) return [...items];
  const all = [...items];
  const byId = new Map<string, TriageItem>();
  const byPage = new Map<string, TriageItem>();
  const know = (item: TriageItem) => {
    for (const e of item.evidence) if (!byId.has(e.id)) byId.set(e.id, item);
    if (item.page !== undefined && !byPage.has(item.page)) byPage.set(item.page, item);
  };
  // Of two with one page the one `joinSources` takes.
  for (const item of [...items].sort((a, b) => (a.thread < b.thread ? -1 : 1))) know(item);

  const found = new Map<TriageItem, GatheredFinding[]>();
  for (const finding of [...findings].sort(byWeight)) {
    const page = pageOf(finding.page);
    let item =
      (page === undefined ? undefined : byPage.get(page)) ??
      byId.get(`${finding.connector}/${finding.source_id}`);
    if (item === undefined) {
      const made = await make(finding);
      if (made === null) continue;
      item = page === undefined ? made : { ...made, page };
      all.push(item);
      know(item);
    }
    const others = found.get(item);
    if (others) others.push(finding);
    else found.set(item, [finding]);
  }
  return all.map((item) => {
    const of = found.get(item);
    return of === undefined ? item : { ...item, found: bounded(of) };
  });
}

/** The weightiest, each once: two connectors can read the same thing. */
function bounded(findings: readonly GatheredFinding[]): NonNullable<TriageItem["found"]> {
  const once = new Map(findings.map((f) => [JSON.stringify([f.provider, f.text]), f]));
  let left = MAX_FOUND_POINTS;
  return [...once.values()].slice(0, MAX_FOUND_PER_ITEM).map(({ provider, text, points }) => {
    const counted = Math.min(points, left);
    left -= counted;
    return { provider, text, points: counted };
  });
}

function byWeight(a: GatheredFinding, b: GatheredFinding): number {
  const [x, y] = [a, b].map((f) =>
    JSON.stringify([f.connector, f.source_id, f.provider, f.text]),
  ) as [string, string];
  return b.points - a.points || (x < y ? -1 : x > y ? 1 : 0);
}

/** An item for something only a pack found. Nobody asks: it has no sender and no signals. */
export function foundItem(
  host: Pick<TriageHost, "describing" | "describe">,
  { connector, source_id, at }: TriageFinding,
  item: RawItem,
): TriageItem | null {
  const provider = host.describing().find((c) => c.id === connector)?.provider;
  if (provider === undefined) return null;
  const described = host.describe(connector, item);
  if (described === null) return null;
  const { kind, title, link, reply } = described;
  const id = `${connector}/${source_id}`;
  const when = at ?? item.occurred_at;
  return {
    id,
    thread: id,
    kind,
    title,
    from_me: false,
    ...(when === undefined ? {} : { at: when }),
    signals: [],
    ...(reply === undefined ? {} : { reply: { connector, ...reply } }),
    evidence: [{ id, provider, title, ...(link === undefined ? {} : { link }) }],
  };
}
