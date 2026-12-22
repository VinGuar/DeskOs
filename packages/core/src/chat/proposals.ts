import { z } from "zod";
import { PRIORITIES } from "../entities/notes.ts";
import type { SelectedContext } from "./context.ts";
import {
  type ChatProposal,
  type ChatProposalInput,
  chatProposalSchema,
  MAX_PROPOSAL_BODY_CHARS,
  MAX_PROPOSAL_TITLE_CHARS,
  PROPOSAL_KINDS,
  type ProposalKind,
} from "./conversation-store.ts";

/**
 * Ask's proposals (F13, M2b-T03). The model has no tools, so it suggests an
 * action as a block in its answer:
 *
 *     ::: proposal work-item
 *     title: Send the budget
 *     due: 2026-12-23
 *     ---
 *     Finish the numbers first.
 *     :::
 *
 * Valid blocks are taken out of the text and saved as inert proposals; only
 * the owner's accept runs one. Malformed blocks stay in the text, so nothing
 * the model wrote is hidden. Design: DECISIONS.md "Ask proposals, redaction,
 * and injection corpus (M2b-T03)".
 */

/** Most proposals kept from one answer; later blocks stay in the text. */
export const MAX_PROPOSALS_PER_ANSWER = 5;

const OPEN = /^[ \t]*:::[ \t]*proposal[ \t]+([A-Za-z-]+)[ \t]*$/;
const CLOSE = /^[ \t]*:::[ \t]*$/;
const HEADER = /^[ \t]*([a-z_-]+)[ \t]*:[ \t]*(.*?)[ \t]*$/;
const SEPARATOR = /^[ \t]*---[ \t]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Header lines each kind takes. Reply has no title line: it is named after its target. */
const HEADERS: Record<ProposalKind, readonly string[]> = {
  note: ["title"],
  "work-item": ["title", "due", "priority"],
  job: ["title"],
  reply: ["to"],
};

export interface ExtractedProposals {
  /** The answer with valid proposal blocks removed. */
  content: string;
  proposals: ChatProposalInput[];
}

/**
 * Takes proposal blocks out of an answer. A reply must name a source that
 * was sent with the question (`to: S2`); its target is that source.
 */
export function extractProposals(
  answer: string,
  sent: readonly Pick<SelectedContext, "ref" | "kind" | "id" | "title">[],
): ExtractedProposals {
  const lines = answer.split("\n");
  const kept: string[] = [];
  const proposals: ChatProposalInput[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const open = OPEN.exec(line.replace(/\r$/, ""));
    if (!open) {
      kept.push(line);
      i++;
      continue;
    }
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = (lines[j] as string).replace(/\r$/, "");
      if (CLOSE.test(l)) {
        end = j;
        break;
      }
      if (OPEN.test(l)) break;
    }
    if (end < 0) {
      kept.push(line);
      i++;
      continue;
    }
    const block = lines.slice(i + 1, end).map((l) => l.replace(/\r$/, ""));
    const parsed =
      proposals.length < MAX_PROPOSALS_PER_ANSWER
        ? parseBlock((open[1] as string).toLowerCase(), block, sent, proposals.length + 1)
        : null;
    if (parsed) {
      proposals.push(parsed);
    } else {
      kept.push(...lines.slice(i, end + 1));
    }
    i = end + 1;
  }
  const content = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { content, proposals };
}

function parseBlock(
  kind: string,
  block: readonly string[],
  sent: readonly Pick<SelectedContext, "ref" | "kind" | "id" | "title">[],
  n: number,
): ChatProposalInput | null {
  if (!(PROPOSAL_KINDS as readonly string[]).includes(kind)) return null;
  const k = kind as ProposalKind;
  const allowed = HEADERS[k];
  const headers = new Map<string, string>();
  let at = 0;
  for (; at < block.length; at++) {
    const l = block[at] as string;
    if (SEPARATOR.test(l)) {
      at++;
      break;
    }
    const h = HEADER.exec(l);
    if (!h || !allowed.includes(h[1] as string) || headers.has(h[1] as string)) break;
    headers.set(h[1] as string, h[2] as string);
  }
  const body = block.slice(at).join("\n").trim();
  if (body.length > MAX_PROPOSAL_BODY_CHARS) return null;
  const base = { id: `P${n}`, kind: k, body, status: "open" as const };

  if (k === "reply") {
    const ref = headers.get("to") ?? "";
    const target = sent.find((s) => s.ref === ref);
    if (!target || body.length === 0) return null;
    return {
      ...base,
      title: clip(`Reply to ${oneLine(target.title) || target.id}`),
      target: { ref: target.ref, kind: target.kind, id: target.id, title: clip(target.title) },
    };
  }
  const title = oneLine(headers.get("title") ?? "");
  if (title.length === 0 || title.length > MAX_PROPOSAL_TITLE_CHARS) return null;
  if (k === "job" && body.length === 0) return null;
  if (k === "work-item") {
    const due = headers.get("due");
    const priority = headers.get("priority")?.toLowerCase();
    if (due !== undefined && !validDate(due)) return null;
    if (priority !== undefined && !(PRIORITIES as readonly string[]).includes(priority)) {
      return null;
    }
    return {
      ...base,
      title,
      ...(due === undefined ? {} : { due }),
      ...(priority === undefined ? {} : { priority: priority as (typeof PRIORITIES)[number] }),
    };
  }
  return { ...base, title };
}

function validDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(title: string): string {
  return title.length <= MAX_PROPOSAL_TITLE_CHARS
    ? title
    : `${title.slice(0, MAX_PROPOSAL_TITLE_CHARS - 3)}...`;
}

/** The owner's changes to a proposal before accepting it. `null` clears an optional field. */
export const proposalEditsSchema = z
  .object({
    title: z.string().trim().min(1).max(MAX_PROPOSAL_TITLE_CHARS).optional(),
    body: z.string().max(MAX_PROPOSAL_BODY_CHARS).optional(),
    due: z.iso.date().nullable().optional(),
    priority: z.enum(PRIORITIES).nullable().optional(),
  })
  .strict();
export type ProposalEdits = z.input<typeof proposalEditsSchema>;

/** Fields the owner may change per kind. A reply's target never changes. */
const EDITABLE: Record<ProposalKind, readonly (keyof ProposalEdits)[]> = {
  note: ["title", "body"],
  "work-item": ["title", "body", "due", "priority"],
  job: ["title", "body"],
  reply: ["body"],
};

export class InvalidProposalEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidProposalEditError";
  }
}

/** The proposal with the owner's edits, validated. */
export function applyProposalEdits(p: ChatProposal, edits: ProposalEdits = {}): ChatProposal {
  const parsed = proposalEditsSchema.safeParse(edits);
  if (!parsed.success)
    throw new InvalidProposalEditError(parsed.error.issues[0]?.message ?? "bad edits");
  const e = parsed.data;
  for (const key of Object.keys(e) as (keyof ProposalEdits)[]) {
    if (!EDITABLE[p.kind].includes(key)) {
      throw new InvalidProposalEditError(`a ${p.kind} proposal has no ${key} to change`);
    }
  }
  const next: Record<string, unknown> = { ...p };
  if (e.title !== undefined) next.title = oneLine(e.title);
  if (e.body !== undefined) next.body = e.body.trim();
  for (const key of ["due", "priority"] as const) {
    if (e[key] === null) delete next[key];
    else if (e[key] !== undefined) next[key] = e[key];
  }
  const out = chatProposalSchema.parse(next);
  if ((out.kind === "job" || out.kind === "reply") && out.body.length === 0) {
    throw new InvalidProposalEditError(`a ${out.kind} proposal needs text`);
  }
  return out;
}
