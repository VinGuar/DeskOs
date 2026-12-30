import type { JobRepository } from "../entities/jobs.ts";
import type { IndexedNote, NoteIndex } from "../search/note-index.ts";
import type { Vault } from "../vault/vault.ts";
import type { ChatContextSource, ContextItem, ContextQuery, ContextTarget } from "./context.ts";
import { termOverlap } from "./context.ts";

const WORK_ITEM = "work-item";
const SNAPSHOT = "context-snapshot";
const OPEN_STATES = new Set(["open", "in_progress", "blocked"]);
/** Background items: at most this many open work items and recent jobs. */
const RECENT_WORK_ITEMS = 30;
const RECENT_JOBS = 8;
const FIELD_CAP = 1500;

/** Scales a search score to 0.5..1 relative to the best hit. */
function matchScore(score: number, best: number): number {
  return best > 0 ? 0.5 + 0.5 * Math.min(1, score / best) : 0.5;
}

function cap(text: string, max = FIELD_CAP): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)} [cut]`;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null;
}

function lines(fields: [string, unknown][]): string {
  return fields
    .map(([k, v]) => {
      const s = Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : str(v);
      return s ? `${k}: ${s}` : null;
    })
    .filter((l): l is string => l !== null)
    .join("\n");
}

async function bodyOf(vault: Vault, notePath: string): Promise<string | null> {
  try {
    const read = await vault.read(notePath);
    return read.status === "invalid" ? null : read.body;
  } catch {
    // Removed or unreadable since it was indexed.
    return null;
  }
}

/**
 * Notes in the vault that are not work items, found by the question's words.
 * Snapshots are left out: they only repeat what other sources say, later.
 */
export class NotesContextSource implements ChatContextSource {
  readonly label = "Notes";
  readonly kinds = ["note"] as const;
  readonly #vault: Vault;
  readonly #index: NoteIndex;

  constructor(opts: { vault: Vault; index: NoteIndex }) {
    this.#vault = opts.vault;
    this.#index = opts.index;
  }

  async search(q: ContextQuery, signal: AbortSignal): Promise<ContextItem[]> {
    if (q.terms.length === 0) return [];
    const hits = this.#index
      .search(q.terms.join(" "))
      .filter((h) => h.note.status !== "invalid")
      .filter((h) => h.note.type !== WORK_ITEM && h.note.type !== SNAPSHOT)
      .slice(0, q.limit);
    const best = hits[0]?.score ?? 0;
    const out: ContextItem[] = [];
    for (const h of hits) {
      if (signal.aborted) break;
      const body = await bodyOf(this.#vault, h.note.path);
      if (body === null) continue;
      out.push({
        kind: "note",
        id: h.note.path,
        title: h.note.title,
        text: [
          lines([
            ["Path", h.note.path],
            ["Type", h.note.type],
          ]),
          cap(body, 6000),
        ]
          .filter((s) => s.length > 0)
          .join("\n\n"),
        relevance: "match",
        score: matchScore(h.score, best),
      });
    }
    return out;
  }

  async resolve(kind: string, id: string): Promise<ContextTarget | null> {
    if (kind !== "note") return null;
    const note = this.#index.get(id);
    if (!note || note.status === "invalid" || note.type === WORK_ITEM) return null;
    return { kind, id, title: note.title, view: "note" };
  }
}

/** Work items: those the question names, plus every open one in brief for planning. */
export class WorkItemsContextSource implements ChatContextSource {
  readonly label = "Work items";
  readonly kinds = [WORK_ITEM] as const;
  readonly #vault: Vault;
  readonly #index: NoteIndex;

  constructor(opts: { vault: Vault; index: NoteIndex }) {
    this.#vault = opts.vault;
    this.#index = opts.index;
  }

  async search(q: ContextQuery, signal: AbortSignal): Promise<ContextItem[]> {
    const out: ContextItem[] = [];
    const matched = new Set<string>();
    if (q.terms.length > 0) {
      const hits = this.#index
        .search(q.terms.join(" "), { type: WORK_ITEM, limit: q.limit })
        .filter((h) => h.note.status === "entity" && h.note.id !== undefined);
      const best = hits[0]?.score ?? 0;
      for (const h of hits) {
        if (signal.aborted) break;
        const body = await bodyOf(this.#vault, h.note.path);
        if (body === null) continue;
        matched.add(h.note.id as string);
        out.push({
          kind: WORK_ITEM,
          id: h.note.id as string,
          title: h.note.title,
          text: [details(h.note), cap(body)].filter((s) => s.length > 0).join("\n\n"),
          relevance: "match",
          score: matchScore(h.score, best),
        });
      }
    }
    const open = this.#index
      .list({ type: WORK_ITEM, status: "entity" })
      .filter((n) => n.id !== undefined && !matched.has(n.id))
      .filter((n) => OPEN_STATES.has(String(n.frontmatter?.status ?? "open")))
      .sort(byDueThenNewest)
      .slice(0, RECENT_WORK_ITEMS);
    open.forEach((n, i) => {
      out.push({
        kind: WORK_ITEM,
        id: n.id as string,
        title: n.title,
        text: details(n),
        relevance: "recent",
        score: 0.4 - i * 0.005,
      });
    });
    return out;
  }

  async resolve(kind: string, id: string): Promise<ContextTarget | null> {
    if (kind !== WORK_ITEM) return null;
    const note = this.#index.getById(id);
    if (!note || note.type !== WORK_ITEM) return null;
    return { kind, id, title: note.title, view: "work-item" };
  }
}

function details(n: IndexedNote): string {
  const f = n.frontmatter ?? {};
  return lines([
    ["Status", f.status ?? "open"],
    ["Due", f.due],
    ["Priority", f.priority],
    ["Owner", f.owner],
    ["Tags", f.tags],
    ["Updated", f.updated_at],
  ]);
}

/** Due soonest first (no due date last), then most recently changed. */
function byDueThenNewest(a: IndexedNote, b: IndexedNote): number {
  const da = str(a.frontmatter?.due);
  const db = str(b.frontmatter?.due);
  if (da && db && da !== db) return da < db ? -1 : 1;
  if (da && !db) return -1;
  if (!da && db) return 1;
  return b.mtimeMs - a.mtimeMs;
}

/** Agent jobs and their results: those the question names, plus the latest few in brief. */
export class JobsContextSource implements ChatContextSource {
  readonly label = "Jobs";
  readonly kinds = ["job"] as const;
  readonly #jobs: JobRepository;

  constructor(opts: { jobs: JobRepository }) {
    this.#jobs = opts.jobs;
  }

  async search(q: ContextQuery): Promise<ContextItem[]> {
    const jobs = (await this.#jobs.list({}, () => {})).sort((a, b) =>
      b.created_at.localeCompare(a.created_at),
    );
    const scored = jobs
      .map((job) => {
        const title = termOverlap(q.terms, job.title);
        const rest = termOverlap(
          q.terms,
          `${job.instructions}\n${job.last_run?.result ?? ""}\n${job.error ?? ""}`,
        );
        return { job, overlap: Math.max(title, rest * 0.8) };
      })
      .filter((s) => s.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap)
      .slice(0, q.limit);
    const best = scored[0]?.overlap ?? 0;
    const matched = new Set(scored.map((s) => s.job.id));
    const out: ContextItem[] = scored.map(({ job, overlap }) => ({
      kind: "job",
      id: job.id,
      title: job.title,
      text: jobText(job, true),
      relevance: "match",
      score: matchScore(overlap, best),
    }));
    jobs
      .filter((j) => !matched.has(j.id))
      .slice(0, RECENT_JOBS)
      .forEach((job, i) => {
        out.push({
          kind: "job",
          id: job.id,
          title: job.title,
          text: jobText(job, false),
          relevance: "recent",
          score: 0.3 - i * 0.01,
        });
      });
    return out;
  }

  async resolve(kind: string, id: string): Promise<ContextTarget | null> {
    if (kind !== "job") return null;
    try {
      const job = await this.#jobs.get(id);
      return job ? { kind, id, title: job.title, view: "job" } : null;
    } catch {
      // Invalid id, unreadable, or another workspace's record.
      return null;
    }
  }
}

function jobText(job: Awaited<ReturnType<JobRepository["get"]>> & object, full: boolean): string {
  const summary = job.last_run?.result ?? null;
  return lines([
    ["State", job.state],
    ["Created", job.created_at],
    ["Instructions", full ? cap(job.instructions) : cap(job.instructions, 200)],
    ["Agent summary", summary ? (full ? cap(summary) : cap(summary, 300)) : null],
    ["Error", job.error ? cap(job.error, 500) : null],
    [
      "Changes",
      job.changes
        ? `${job.changes.files} files, +${job.changes.additions} -${job.changes.deletions}`
        : null,
    ],
    ["Tests", job.test_run?.outcome],
    ["Delivered", job.delivered?.summary],
    ["Cost USD", job.cost_total_usd > 0 ? job.cost_total_usd.toFixed(2) : null],
  ]);
}
