import { queryTerms } from "../chat/context.ts";
import type { Job, JobRepository, JobState } from "../entities/jobs.ts";
import type { WorkspaceBus } from "../events/bus.ts";
import { jobStateTopic, jobUpdatedTopic } from "../jobs/job-manager.ts";
import { FINAL_JOB_STATES } from "../jobs/job-states.ts";
import { sandboxDirName } from "../sandbox/sandbox.ts";
import { cutText, oneLine } from "../util/text.ts";
import {
  type ContextProvider,
  type ContextSubject,
  factRef,
  type ProvidedFact,
} from "./provider.ts";
import {
  fieldNamesNote,
  type References,
  referencesOf,
  targetIsNote,
  textHasLink,
} from "./references.ts";

const MAX_JOBS = 5;
const MAX_ERROR_CHARS = 300;
/** A shorter id could be any word of the text. */
const MIN_ID_CHARS = 12;

const STATES: Readonly<Record<JobState, string>> = {
  queued: "waiting to start",
  starting: "starting",
  running: "running",
  needs_input: "waiting for your answer",
  review: "waiting for your review",
  approved: "approved",
  rejected: "rejected",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "interrupted, can be resumed",
};

const TESTS = {
  passed: "tests passed",
  failed: "tests failed",
  timed_out: "tests took too long",
  error: "tests could not run",
} as const;

/**
 * Jobs about the work item: those made for it, those it names, those whose
 * instructions name it or an address of its, and those with every word of its
 * title. Linked ones first, then unfinished ones, then the latest.
 */
export class JobsContextProvider implements ContextProvider {
  readonly label = "Jobs";
  readonly #jobs: Pick<JobRepository, "list">;
  readonly #bus: Pick<WorkspaceBus, "subscribe">;

  constructor(opts: {
    jobs: Pick<JobRepository, "list">;
    bus: Pick<WorkspaceBus, "subscribe">;
  }) {
    this.#jobs = opts.jobs;
    this.#bus = opts.bus;
  }

  watch(changed: () => void): () => void {
    const subs = [
      this.#bus.subscribe(jobStateTopic, () => changed()),
      this.#bus.subscribe(jobUpdatedTopic, () => changed()),
    ];
    return () => {
      for (const s of subs) s.unsubscribe();
    };
  }

  async collect(subject: ContextSubject): Promise<ProvidedFact[]> {
    const refs = referencesOf(subject);
    const { source_ref: ref, links = [] } = subject.item;
    const text = [subject.title, ref ?? "", ...links, subject.body].join("\n");
    const found: { job: Job; linked: boolean }[] = [];
    // An unreadable record is reported by the job queue; the others still count.
    for (const job of await this.#jobs.list({}, () => {})) {
      const linked = isLinked(job, subject, refs, text);
      if (linked || hasAllWords(job, refs.words)) found.push({ job, linked });
    }
    const open = (j: Job) => !FINAL_JOB_STATES.includes(j.state);
    found.sort(
      (a, b) =>
        Number(b.linked) - Number(a.linked) ||
        Number(open(b.job)) - Number(open(a.job)) ||
        Date.parse(b.job.updated_at) - Date.parse(a.job.updated_at),
    );
    // A failed one that was followed by another is history.
    const latest = found
      .filter((f) => f.linked)
      .reduce<Job | null>(
        (a, { job }) => (a && Date.parse(a.created_at) >= Date.parse(job.created_at) ? a : job),
        null,
      );
    return found.slice(0, MAX_JOBS).map(({ job, linked }) => ({
      label: linked ? "Linked job" : "Related job",
      value: `${oneLine(job.title)}: ${standing(job)}`,
      source_ref: factRef("job", job.id),
      observed_at: job.updated_at,
      ...(linked ? { activity: "item" as const, ...waitsFor(job, job === latest) } : {}),
    }));
  }
}

/** What the owner has to do before the job, and with it the work item, goes on. */
function waitsFor(job: Job, isLatest: boolean): Pick<ProvidedFact, "blocking" | "next"> {
  switch (job.state) {
    case "needs_input":
      return { blocking: true, next: "Answer the job's question" };
    case "review":
      return { blocking: true, next: "Review what the job did" };
    case "interrupted":
      return isLatest ? { blocking: true, next: "Resume the job, or discard it" } : {};
    case "failed":
      return isLatest ? { blocking: true, next: "See why the job failed" } : {};
    default:
      return {};
  }
}

function isLinked(job: Job, subject: ContextSubject, refs: References, text: string): boolean {
  if (fieldNamesNote(job.work_item, subject)) return true;
  // By its id, or by the name of its sandbox, which providers build their own names from.
  const names = [job.id, sandboxDirName(job.id)].filter((n) => n.length >= MIN_ID_CHARS);
  if (names.some((n) => text.includes(n))) return true;
  const said = `${job.title}\n${job.instructions}`;
  if (refs.links.some((l) => textHasLink(said, l))) return true;
  return [...said.matchAll(/\[\[([^[\]|#\n]{1,300})/g)].some((m) =>
    targetIsNote((m[1] as string).trim(), subject),
  );
}

function hasAllWords(job: Job, words: readonly string[]): boolean {
  if (words.length === 0) return false;
  const own = queryTerms(job.title);
  return words.every((w) => own.includes(w));
}

function standing(job: Job): string {
  const { changes, test_run: tests, error } = job;
  const parts: string[] = [STATES[job.state]];
  if (changes) parts.push(`${changes.files} ${changes.files === 1 ? "file" : "files"} changed`);
  if (tests) parts.push(TESTS[tests.outcome]);
  if (error && (job.state === "failed" || job.state === "interrupted"))
    parts.push(cutText(oneLine(error), MAX_ERROR_CHARS));
  return parts.join("; ");
}
