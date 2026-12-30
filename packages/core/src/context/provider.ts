import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import type { ContextFact, WorkItem } from "../entities/notes.ts";
import { defineExtensionPoint } from "../packs/extension-points.ts";
import { redactSecrets } from "../redact/secrets.ts";
import { cutText, oneLine, tidyText } from "../util/text.ts";
import { noteTimestampSchema } from "../vault/schema.ts";

/**
 * Where a snapshot's facts come from (F3, M5-T01). A provider is asked about
 * one work item and answers with short facts, each naming the thing it came
 * from. Core contributes threads and events; packs add their own through
 * `contextProviderPoint`. Facts are untrusted data. Design: DECISIONS.md
 * "Context providers (M5-T01)".
 */

/** The work item a provider is asked about, and what it names. */
export interface ContextSubject {
  readonly id: string;
  readonly title: string;
  readonly status: WorkItem["status"];
  /** The note's path in the vault. */
  readonly path: string;
  readonly item: WorkItem;
  readonly body: string;
}

/** What a provider hands over. `gatherContext` checks it and adds the provider's id. */
export interface ProvidedFact {
  /** What it is, in a few words. */
  label: string;
  /**
   * The fact, short. It is stored in the vault, so it holds no message bodies:
   * those are deleted after the retention period, and `source_ref` leads to them.
   */
  value: string;
  /** What to open, from `factRef`. */
  source_ref?: string;
  /** When it was so: the last message, the last change. */
  observed_at?: string;
  /** When it takes place, for something on a timeline. A date alone is a whole day. */
  occurs_at?: string;
  /**
   * Work that was done at `observed_at`: on this work item, or, when nothing
   * says on which, somewhere in the workspace. Not for what others wrote.
   */
  activity?: "item" | "workspace";
  /** The work item cannot go on until this changes. Only for what is surely the item's. */
  blocking?: boolean;
  /** What the owner could do about it, as one short instruction. Only for what is surely the item's. */
  next?: string;
}

export interface ContextProvider {
  /** Shown to the owner, also when the provider fails. */
  readonly label: string;
  /** Facts about the work item, the most useful first. None is a normal answer. */
  collect(subject: ContextSubject, signal: AbortSignal): Promise<readonly ProvidedFact[]>;
  /**
   * Calls `changed` when facts may have changed for a reason other than a note
   * in the vault, which the caller follows itself. Returns the way to stop.
   */
  watch?(changed: () => void): () => void;
}

export const contextProviderPoint = defineExtensionPoint(
  "context-provider",
  z.custom<ContextProvider>(
    (v) =>
      typeof v === "object" &&
      v !== null &&
      typeof (v as ContextProvider).label === "string" &&
      (v as ContextProvider).label.length > 0 &&
      typeof (v as ContextProvider).collect === "function" &&
      ((v as ContextProvider).watch === undefined ||
        typeof (v as ContextProvider).watch === "function"),
    { message: "a context provider needs a label and collect" },
  ),
);

const FACT_REF = /^([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)?):([\s\S]+)$/;

/** A `source_ref`: a kind and id that a `ChatContextSource` can resolve. */
export const factRef = (kind: string, id: string): string => `${kind}:${id}`;

export function parseFactRef(ref: string): { kind: string; id: string } | null {
  const m = FACT_REF.exec(ref);
  return m ? { kind: m[1] as string, id: m[2] as string } : null;
}

export const DEFAULT_PROVIDER_TIMEOUT_MS = 10_000;
export const MAX_FACTS_PER_PROVIDER = 20;
export const MAX_FACT_CHARS = 2000;
const MAX_LABEL_CHARS = 80;
const MAX_NEXT_CHARS = 200;

const providedFactSchema = z.object({
  label: z.string(),
  value: z.string(),
  source_ref: z.string().max(700).regex(FACT_REF).optional(),
  observed_at: noteTimestampSchema.optional(),
  occurs_at: noteTimestampSchema.optional(),
  activity: z.enum(["item", "workspace"]).optional(),
  blocking: z.boolean().optional(),
  next: z.string().optional(),
});

export interface GatherOptions {
  /** Ids are unique: `core.threads`, or `<pack>.<id>` for a contribution. */
  providers: readonly { id: string; provider: ContextProvider }[];
  subject: ContextSubject;
  signal: AbortSignal;
  /** For each provider; they are asked all at once. */
  timeoutMs?: number;
  clock?: Clock;
  onError?: (err: unknown) => void;
}

export interface GatheredContext {
  /** In the order of the providers. */
  facts: ContextFact[];
  /** Ids of providers that gave no answer: what they said before may still hold. */
  failed: string[];
}

/**
 * Asks every provider about one work item. One that fails or takes too long
 * does not hold up the others. Text is cleaned, stripped of secrets (SPEC
 * 9.6), and only then cut, so half a secret never slips through. Rejects only
 * when `signal` aborts.
 */
export async function gatherContext(opts: GatherOptions): Promise<GatheredContext> {
  const { providers, subject, signal } = opts;
  const report = opts.onError ?? (() => {});
  signal.throwIfAborted();
  const answers = await Promise.all(
    providers.map(async ({ id, provider }) => {
      try {
        const given = await ask(provider, subject, signal, opts);
        return { id, facts: checked(id, given, report) };
      } catch (err) {
        if (!signal.aborted) report(err);
        return { id, facts: null };
      }
    }),
  );
  signal.throwIfAborted();
  return {
    facts: answers.flatMap((a) => a.facts ?? []),
    failed: answers.filter((a) => a.facts === null).map((a) => a.id),
  };
}

async function ask(
  provider: ContextProvider,
  subject: ContextSubject,
  outer: AbortSignal,
  opts: { clock?: Clock; timeoutMs?: number },
): Promise<readonly ProvidedFact[]> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  outer.addEventListener("abort", stop, { once: true });
  const timer = (opts.clock ?? systemClock).setTimeout(
    stop,
    opts.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
  );
  try {
    const late = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error(`${provider.label}: no answer in time`)),
        { once: true },
      );
    });
    return await Promise.race([provider.collect(subject, controller.signal), late]);
  } finally {
    timer.cancel();
    outer.removeEventListener("abort", stop);
  }
}

function checked(id: string, given: unknown, report: (err: unknown) => void): ContextFact[] {
  if (!Array.isArray(given)) throw new Error(`context provider ${id} did not give a list`);
  const out: ContextFact[] = [];
  let malformed = 0;
  for (const raw of given) {
    if (out.length >= MAX_FACTS_PER_PROVIDER) break;
    const parsed = providedFactSchema.safeParse(raw);
    if (!parsed.success) {
      malformed++;
      continue;
    }
    const { label, value, next: step = "", ...rest } = parsed.data;
    const next = cutText(redactSecrets(oneLine(step)).text, MAX_NEXT_CHARS);
    const fact = {
      ...rest,
      provider: id,
      label: cutText(redactSecrets(oneLine(label)).text, MAX_LABEL_CHARS),
      value: cutText(redactSecrets(tidyText(value)).text, MAX_FACT_CHARS),
      ...(next === "" ? {} : { next }),
    };
    if (fact.label !== "" && fact.value !== "") out.push(fact);
  }
  if (malformed > 0) report(new Error(`context provider ${id} gave ${malformed} malformed facts`));
  return out;
}
