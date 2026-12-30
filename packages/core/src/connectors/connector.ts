import { z } from "zod";
import type { Approval } from "../approvals/approval-gate.ts";
import { type Capability, capabilitySchema, connectorKindSchema } from "../capabilities.ts";
import { MAX_LINKS, PAGE_MAX, pageOf } from "../triage/links.ts";

/** Generic kinds core knows about. Packs use their own kinds; any valid kind name is accepted. */
export const CORE_CONNECTOR_KINDS = ["chat", "email", "calendar", "docs", "storage"] as const;

/** Connector ids: lowercase, digits, dashes. No `:`, which separates the id in act targets. */
export const CONNECTOR_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DOTTED = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const isoInstant = z.iso.datetime({ offset: true });
const page = z
  .string()
  .max(PAGE_MAX)
  .refine((v) => pageOf(v) === v, "not an address as pageOf gives it");

export const HEALTH_STATUSES = [
  "unknown",
  "ok",
  "degraded",
  "rate_limited",
  "unauthorized",
  "error",
] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export const healthSchema = z.object({
  status: z.enum(HEALTH_STATUSES),
  message: z.string().max(500).optional(),
  retry_after_ms: z.number().int().nonnegative().optional(),
});
export type HealthReport = z.output<typeof healthSchema>;
export interface Health extends HealthReport {
  readonly checked_at: string | null;
}

/** One item from a source. `data` is untrusted third-party content (SPEC 9.4). */
export const rawItemSchema = z.object({
  /** The item's id at the source. Stable across syncs, so ingestion stays idempotent. */
  source_id: z.string().min(1).max(512),
  /** Dotted item kind, for example `message` or `calendar.event`. */
  kind: z.string().regex(DOTTED),
  occurred_at: isoInstant.optional(),
  data: z.unknown(),
  /**
   * Keys of `data` that hold what somebody wrote: a body, a text, a
   * description. They are deleted once the retention period is over (SPEC
   * 9.8); the rest of `data` stays.
   */
  raw: z.array(z.string().min(1).max(100)).max(50).optional(),
});
export type RawItem = z.output<typeof rawItemSchema>;

/**
 * Where a listing's `source_id`s begin. It ends in a separator, so `a:` never
 * covers `ab:1`.
 */
const listingPrefix = z.string().min(2).max(512).regex(/[:/]$/, "must end in : or /");

/**
 * Part of a complete listing of what the source has under `prefix`. The page
 * with `last` ends it: what the pages of the same `mark` did not name is gone at
 * the source and is deleted. Nothing is deleted for a listing whose `first`
 * page was not seen. Prefixes of one connector must not begin one another.
 */
export const listingSchema = z.object({
  prefix: listingPrefix,
  /** The same on every page of one listing, another one for the next listing. */
  mark: z.string().min(1).max(100),
  first: z.boolean(),
  last: z.boolean(),
  /**
   * The time it covers, by `occurred_at`, as the first page gives it. Items
   * outside it stay, and so do items without a time when there is a bound.
   * Leave room for what the source counts differently.
   */
  from: isoInstant.optional(),
  to: isoInstant.optional(),
});
export type Listing = z.output<typeof listingSchema>;

/** True when one prefix begins the other, the same one included. */
export const prefixesOverlap = (a: string, b: string): boolean =>
  a.startsWith(b) || b.startsWith(a);

export const fetchPageSchema = z.object({
  items: z.array(rawItemSchema),
  /** Complete listings this page is part of. Leave it out for a page of changes. */
  listings: z
    .array(listingSchema)
    .max(100)
    .refine(
      (all) =>
        all.every((a, i) => all.every((b, j) => j <= i || !prefixesOverlap(a.prefix, b.prefix))),
      "listings of one page must not overlap",
    )
    .optional(),
  /** Opaque cursor to pass next time. null: start over next time. */
  next: z.string().max(4096).nullable(),
  /** More items are available right now. */
  more: z.boolean().default(false),
});
export type FetchPage = z.output<typeof fetchPageSchema>;

export const draftRequestSchema = z.object({
  type: z.string().regex(DOTTED),
  target: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type DraftRequest = z.output<typeof draftRequestSchema>;

export const draftSchema = z.object({
  /** Id of the draft at the source, when the source stores drafts. */
  id: z.string().min(1).optional(),
  type: z.string().regex(DOTTED),
  target: z.string().min(1),
  /** Human-readable rendering for the review screen. */
  preview: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type Draft = z.output<typeof draftSchema>;

/**
 * What Ask may call an item (F13). `item` is anything else, named in its
 * title. Plain words, so they are safe in a prompt.
 */
export const DESCRIBED_KINDS = ["message", "email", "event", "document", "item"] as const;
export type DescribedKind = (typeof DESCRIBED_KINDS)[number];

/** Longest title and text a description may have; the host cuts longer ones. */
export const DESCRIBED_TITLE_MAX = 300;
export const DESCRIBED_TEXT_MAX = 20_000;

/**
 * A synced item in words, for Ask and for showing it to the owner. Everything
 * in it came from the source and is untrusted.
 */
export const itemDescriptionSchema = z
  .object({
    kind: z.enum(DESCRIBED_KINDS),
    /** One line: a subject, a title, or who said it where. */
    title: z.string().min(1).max(DESCRIBED_TITLE_MAX),
    /** Who, when, and where in lines, then what was written. */
    text: z.string().max(DESCRIBED_TEXT_MAX),
    /** Where it opens at the source. */
    link: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .optional(),
    /** Where a reply to it would be drafted, for connectors that draft replies. */
    reply: z
      .object({ type: z.string().regex(DOTTED), target: z.string().min(1).max(512) })
      .optional(),
  })
  .strict();
export type ItemDescription = z.output<typeof itemDescriptionSchema>;

/**
 * Facts about an item that ranking uses (F4). They say what is there, not how
 * much it matters. `one_recipient`: mail to one address and nobody else, which
 * may still be a shared one. `handed_over`: nothing vouches for its sender or
 * date. `review_asked`: somebody's work waits for the owner to look at it.
 * `on_my_work`: said about work of the owner's; with `changes_asked` when it
 * does not pass as it is, with `unresolved` when remarks on it are still open.
 */
export const TRIAGE_SIGNALS = [
  "direct",
  "names_me",
  "one_recipient",
  "question",
  "invitation",
  "bulk",
  "handed_over",
  "review_asked",
  "assigned",
  "on_my_work",
  "changes_asked",
  "unresolved",
] as const;
export type TriageSignal = (typeof TRIAGE_SIGNALS)[number];

/** What an item asks of the owner, as its connector reads it. All of it is untrusted. */
export const triageNoteSchema = z
  .object({
    /** The same for every item of one conversation of this connector. */
    thread: z.string().min(1).max(512),
    sender: z
      .object({
        name: z.string().min(1).max(200),
        /** An address or an id at the source, to know them again by. */
        id: z.string().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    /** The owner wrote it. */
    from_me: z.literal(true).optional(),
    signals: z.array(z.enum(TRIAGE_SIGNALS)).max(TRIAGE_SIGNALS.length),
    /** The question, in the sender's own words, on one line. */
    ask: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\n\r]+$/)
      .optional(),
    deadline: z.union([z.iso.date(), isoInstant]).optional(),
    /**
     * The words that say until when ("by Friday"), from `findDue`. Core turns
     * them into a deadline: it knows the owner's time zone.
     */
    due: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[^\n\r]+$/)
      .optional(),
    /**
     * The page the thread is about, from `pageOf`, when it has one of its own
     * at the source. From the source's own fields, never out of a text: what
     * points to it, or to a page below it, is taken for the same matter.
     */
    page: page.optional(),
    /** The pages its text points to, from `findLinks`. */
    links: z.array(page).max(MAX_LINKS).optional(),
  })
  .strict();
export type TriageNote = z.output<typeof triageNoteSchema>;

export interface ActRequest {
  readonly type: string;
  readonly target: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export const actResultSchema = z.object({
  /** Reference to what was created or changed at the source. */
  ref: z.string().min(1).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type ActResult = z.output<typeof actResultSchema>;

/**
 * A source of data and, optionally, drafts and actions (SPEC 4.5). Only
 * `ConnectorHost` holds connector objects; features never call them directly.
 */
export interface Connector {
  readonly id: string;
  readonly kind: string;
  /** Who is on the other end, for example a product name. Shown in the UI. */
  readonly provider: string;
  /** What this connector implements. Config decides what is enabled. */
  readonly capabilities: readonly Capability[];
  health(signal: AbortSignal): Promise<HealthReport>;
  fetchSince(cursor: string | null, signal: AbortSignal): Promise<FetchPage>;
  draft?(req: DraftRequest, signal: AbortSignal): Promise<Draft>;
  /**
   * An item this connector brought in, in words (F13), or null if Ask should
   * not see it. Pure and quick: it reads only the item, which may have been
   * purged (its `raw` keys gone).
   */
  describe?(item: RawItem): ItemDescription | null;
  /**
   * What an item asks of the owner (F4), or null when it asks nothing, like a
   * document. Pure and quick, as `describe`. Triage sees only items that are
   * also described.
   */
  triage?(item: RawItem): TriageNote | null;
  /** Called only inside ApprovalGate.execute, with the approval that allowed it. */
  act?(req: ActRequest, approval: Approval, signal: AbortSignal): Promise<ActResult>;
}

/**
 * Throw from a connector to say what kind of failure happened. Anything else
 * thrown counts as `error`.
 */
const FAILURE_BRAND = Symbol.for("deskos.ConnectorFailure");

export class ConnectorFailure extends Error {
  readonly status: "unauthorized" | "rate_limited" | "error";
  readonly retryAfterMs: number | undefined;
  /**
   * For an act: the request may have arrived before this went wrong, so it may
   * have been done. False promises that nothing was changed.
   */
  readonly uncertain: boolean;

  /**
   * True for any ConnectorFailure, including one created by another copy of
   * this module (a connector package that bundles its own core). Use this,
   * not `instanceof`.
   */
  static is(err: unknown): err is ConnectorFailure {
    return typeof err === "object" && err !== null && FAILURE_BRAND in err;
  }
  constructor(
    status: "unauthorized" | "rate_limited" | "error",
    message: string,
    opts: { retryAfterMs?: number; uncertain?: boolean } = {},
  ) {
    super(message);
    this.name = "ConnectorFailure";
    this.status = status;
    this.retryAfterMs = opts.retryAfterMs;
    this.uncertain = opts.uncertain ?? false;
    Object.defineProperty(this, FAILURE_BRAND, { value: true });
  }
}

/** Per-connector settings from workspace config (SPEC 4.7, 9.1). */
export const connectorConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Enabled tiers. `act` is off by default, and on top of it each action type must be listed. */
  capabilities: z.array(capabilitySchema).default(["read", "draft"]),
  act_types: z.array(z.string().regex(DOTTED)).default([]),
});
export type ConnectorConfig = z.output<typeof connectorConfigSchema>;
export type ConnectorConfigInput = z.input<typeof connectorConfigSchema>;

export function validateConnector(connector: Connector): void {
  if (!CONNECTOR_ID_PATTERN.test(connector.id)) {
    throw new Error(`invalid connector id: ${JSON.stringify(connector.id)}`);
  }
  connectorKindSchema.parse(connector.kind);
  if (typeof connector.provider !== "string" || connector.provider.length === 0) {
    throw new Error(`connector ${connector.id} has no provider`);
  }
  z.array(capabilitySchema).parse(connector.capabilities);
  if (connector.capabilities.includes("draft") && typeof connector.draft !== "function") {
    throw new Error(`connector ${connector.id} claims draft but has no draft()`);
  }
  if (connector.describe !== undefined && typeof connector.describe !== "function") {
    throw new Error(`connector ${connector.id} has a describe that is not a function`);
  }
  if (connector.triage !== undefined && typeof connector.triage !== "function") {
    throw new Error(`connector ${connector.id} has a triage that is not a function`);
  }
  if (connector.capabilities.includes("act") && typeof connector.act !== "function") {
    throw new Error(`connector ${connector.id} claims act but has no act()`);
  }
}
