import { createHash } from "node:crypto";
import { z } from "zod";

/** What is read per repository, in this order. */
export const RESOURCES = [
  "pulls",
  "issues",
  "commits",
  "runs",
  "statuses",
  "deployments",
  "threads",
] as const;
export type Resource = (typeof RESOURCES)[number];

/** The host allows 4096 characters. The rest goes to `MAX_REPOSITORIES` repositories. */
export const MAX_PAGE_LINK = 600;
export const MAX_REPOSITORIES = 20;

const KEYS: Readonly<Record<Resource, string>> = {
  pulls: "p",
  issues: "i",
  commits: "c",
  runs: "r",
  statuses: "s",
  deployments: "d",
  threads: "t",
};
const HASH = /^[\w-]{8}$/;
const SEEN = /^([0-9a-z]{1,7})?(?:\.([\w-]{8}))?$/;
const seconds = z.number().int().nonnegative().max(1e11);

/** A listing that did not fit in one call. */
const walkSchema = z.object({
  /** Next page. Absent when the next request starts from the mark instead. */
  page: z.string().min(1).max(MAX_PAGE_LINK).optional(),
  /** The mark to set once the walk is done, in seconds. */
  top: seconds.optional(),
  digest: z.string().regex(HASH).optional(),
});
export type Walk = z.output<typeof walkSchema>;

const cursorSchema = z.object({
  v: z.literal(1),
  /** Where the round stands. Absent between rounds. */
  at: z
    .object({
      repo: z.string().regex(HASH),
      resource: z.enum(RESOURCES),
      walk: walkSchema.optional(),
    })
    .optional(),
  /** By repository, then resource: "<mark, base 36>.<digest>". */
  seen: z.record(z.string().regex(HASH), z.record(z.string(), z.string().regex(SEEN))),
});
export type Cursor = z.output<typeof cursorSchema>;

export interface Seen {
  /** Everything up to this time (seconds) has been handed over. */
  mark?: number | undefined;
  /** Fingerprint of the last answer, so an unchanged one is not handed over again. */
  digest?: string | undefined;
}

export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 8);
}

/** Null for anything unreadable: starting over repeats items, which ingestion allows. */
export function decodeCursor(text: string | null): Cursor | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

export function encodeCursor(cursor: Cursor): string {
  return JSON.stringify(cursor);
}

export function readSeen(cursor: Cursor, repo: string, resource: Resource): Seen {
  const match = SEEN.exec(cursor.seen[repo]?.[KEYS[resource]] ?? "");
  return {
    mark: match?.[1] === undefined ? undefined : Number.parseInt(match[1], 36),
    digest: match?.[2],
  };
}

export function writeSeen(cursor: Cursor, repo: string, resource: Resource, seen: Seen): void {
  const mark = seen.mark === undefined ? "" : seen.mark.toString(36);
  const digest = seen.digest === undefined ? "" : `.${seen.digest}`;
  const forRepo = cursor.seen[repo] ?? {};
  forRepo[KEYS[resource]] = mark + digest;
  cursor.seen[repo] = forRepo;
}
