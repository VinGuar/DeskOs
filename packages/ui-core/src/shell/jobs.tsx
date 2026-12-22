import { type FormEvent, type ReactNode, useState } from "react";
import type {
  JobAction,
  JobLogEntryView,
  JobView,
  NewJobInput,
  SandboxDiffView,
  SandboxProviderView,
  Vocabulary,
} from "../api/client.ts";
import { formatTime } from "./views.tsx";

/** Words for jobs and sandboxes, from the workspace's packs. */
export interface JobLabels {
  job: { singular: string; plural: string };
  sandbox: { singular: string; plural: string };
}

export function jobLabels(vocabulary: Vocabulary | null | undefined): JobLabels {
  return {
    job: vocabulary?.job ?? { singular: "Job", plural: "Jobs" },
    sandbox: vocabulary?.sandbox ?? { singular: "Sandbox", plural: "Sandboxes" },
  };
}

const STATE_LABELS: Record<string, string> = {
  queued: "Queued",
  starting: "Starting",
  running: "Running",
  needs_input: "Waiting for you",
  review: "Ready for review",
  approved: "Approved",
  rejected: "Rejected",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

export function stateLabel(state: string): string {
  return STATE_LABELS[state] ?? state;
}

const LIMIT_LABELS: Record<string, string> = {
  max_cost_usd: "cost limit",
  max_wall_ms: "time limit",
  max_tokens: "token limit",
  max_files_changed: "file change limit",
  max_turns: "turn limit",
};

/** What the owner can do to a job in each state. Mirrors the daemon's state table. */
export function jobActions(state: string): readonly (JobAction | "request-changes")[] {
  switch (state) {
    case "queued":
    case "starting":
    case "running":
    case "needs_input":
      return ["cancel"];
    case "review":
      return ["request-changes", "reject"];
    case "interrupted":
      return ["resume", "discard"];
    default:
      return [];
  }
}

/** True while an agent may be working in the sandbox, so its changes cannot be read yet. */
export function isActive(state: string): boolean {
  return state === "queued" || state === "starting" || state === "running";
}

export type DiffLineKind = "file" | "hunk" | "add" | "del" | "note" | "context";

/** Classifies unified diff lines for display. */
export function diffLines(patch: string): { kind: DiffLineKind; text: string }[] {
  if (patch.length === 0) return [];
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((text) => {
    if (text.startsWith("+++ ") || text.startsWith("--- ") || text.startsWith("diff ")) {
      return { kind: "file", text };
    }
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    if (text.startsWith("\\")) return { kind: "note", text };
    return { kind: "context", text };
  });
}

const MAX_SUMMARY = 300;

function clip(text: string, max = MAX_SUMMARY): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** One line describing a job log entry. Untrusted agent output: shown as text only. */
export function describeLogEntry(entry: JobLogEntryView): string {
  const e = entry as Record<string, unknown>;
  switch (entry.kind) {
    case "started":
      return `Agent started${str(e.model) ? ` (${str(e.model)})` : ""}`;
    case "text":
      return clip(str(e.text));
    case "tool_use":
      return clip(`${str(e.tool)} ${JSON.stringify(e.input ?? {})}`);
    case "tool_result":
      return e.is_error === true ? "Tool failed" : "Tool finished";
    case "denied":
      return clip(`Not allowed: ${str(e.tool)} ${JSON.stringify(e.input ?? {})}`);
    case "stderr":
      return clip(str(e.text));
    case "malformed":
      return clip(`Unreadable output: ${str(e.line)}`);
    case "runner_error":
      return clip(str(e.message));
    case "raw": {
      const message = e.message as { type?: unknown } | undefined;
      return `Other output (${str(message?.type) || "unknown"})`;
    }
    case "finished": {
      const cost = typeof e.cost_usd === "number" ? `, ${formatUsd(e.cost_usd)}` : "";
      return `Agent stopped: ${str(e.outcome)}${cost}`;
    }
    default:
      return entry.kind;
  }
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

function formatLimitValue(limit: string, value: number | null): string {
  if (value === null) return "unknown";
  if (limit === "max_cost_usd") return formatUsd(value);
  if (limit === "max_wall_ms") return `${Math.round(value / 1000)} s`;
  return String(value);
}

function optionalNumber(text: string): number | undefined | "invalid" {
  const t = text.trim();
  if (t.length === 0) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : "invalid";
}

/** Builds the create request from the form, or says what is wrong. */
export function newJobFromForm(form: {
  title: string;
  instructions: string;
  provider: string;
  target: string;
  cost: string;
  minutes: string;
  files: string;
}): { ok: true; input: NewJobInput } | { ok: false; error: string } {
  const title = form.title.trim();
  const instructions = form.instructions.trim();
  if (!title) return { ok: false, error: "Give it a title." };
  if (!instructions) return { ok: false, error: "Say what the agent should do." };
  if (!form.provider) return { ok: false, error: "Pick where it works." };
  const cost = optionalNumber(form.cost);
  const minutes = optionalNumber(form.minutes);
  const files = optionalNumber(form.files);
  if (cost === "invalid" || minutes === "invalid" || files === "invalid") {
    return { ok: false, error: "Limits must be positive numbers." };
  }
  if (files !== undefined && !Number.isInteger(files)) {
    return { ok: false, error: "The file limit must be a whole number." };
  }
  const budget: NonNullable<NewJobInput["budget"]> = {
    ...(cost === undefined ? {} : { max_cost_usd: cost }),
    ...(minutes === undefined ? {} : { max_wall_ms: Math.round(minutes * 60_000) }),
    ...(files === undefined ? {} : { max_files_changed: files }),
  };
  const target = form.target.trim();
  return {
    ok: true,
    input: {
      title,
      instructions,
      provider: form.provider,
      ...(target ? { target } : {}),
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
    },
  };
}

export function QueueView(props: {
  jobs: readonly JobView[];
  providers: readonly SandboxProviderView[];
  labels: JobLabels;
  creating: boolean;
  newJobOpen: boolean;
  onNewJobToggle: (open: boolean) => void;
  onCreate: (input: NewJobInput) => void;
  onOpen: (id: string) => void;
}): ReactNode {
  const { labels } = props;
  return (
    <section aria-label="Queue" className="dk-queue">
      <NewJobForm
        providers={props.providers}
        labels={labels}
        creating={props.creating}
        open={props.newJobOpen}
        onToggle={props.onNewJobToggle}
        onCreate={props.onCreate}
      />
      {props.jobs.length === 0 ? (
        <p className="dk-empty">{`No ${labels.job.plural.toLowerCase()} yet.`}</p>
      ) : (
        <table className="dk-table" aria-label={labels.job.plural}>
          <thead>
            <tr>
              <th scope="col">Title</th>
              <th scope="col">State</th>
              <th scope="col">Cost</th>
              <th scope="col">Files changed</th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            {props.jobs.map((j) => (
              <tr key={j.id} data-job-id={j.id} data-state={j.state}>
                <td>
                  <button type="button" className="dk-link" onClick={() => props.onOpen(j.id)}>
                    {j.title}
                  </button>
                </td>
                <td>
                  <span className={`dk-state dk-state-${j.state}`}>{stateLabel(j.state)}</span>
                </td>
                <td>{formatUsd(j.cost_total_usd)}</td>
                <td>{j.changes ? String(j.changes.files) : ""}</td>
                <td>
                  <time dateTime={j.updated_at}>{formatTime(j.updated_at)}</time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function NewJobForm(props: {
  providers: readonly SandboxProviderView[];
  labels: JobLabels;
  creating: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  onCreate: (input: NewJobInput) => void;
}): ReactNode {
  const [form, setForm] = useState({
    title: "",
    instructions: "",
    provider: "",
    target: "",
    cost: "",
    minutes: "",
    files: "",
  });
  const [error, setError] = useState<string | null>(null);
  const provider = form.provider || props.providers[0]?.id || "";
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const built = newJobFromForm({ ...form, provider });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setError(null);
    props.onCreate(built.input);
    setForm((f) => ({ ...f, title: "", instructions: "" }));
  };
  const singular = props.labels.job.singular;
  return (
    <details
      className="dk-card dk-new-job"
      open={props.open}
      onToggle={(e) => props.onToggle(e.currentTarget.open)}
    >
      <summary>{`New ${singular.toLowerCase()}`}</summary>
      <form onSubmit={submit} aria-label={`New ${singular.toLowerCase()}`}>
        <label htmlFor="job-title">Title</label>
        <input
          id="job-title"
          className="dk-input"
          maxLength={200}
          value={form.title}
          onChange={set("title")}
        />
        <label htmlFor="job-instructions">Instructions for the agent</label>
        <textarea
          id="job-instructions"
          className="dk-input dk-textarea"
          maxLength={20_000}
          rows={6}
          value={form.instructions}
          onChange={set("instructions")}
        />
        <label htmlFor="job-provider">{`Where it works (${props.labels.sandbox.singular.toLowerCase()})`}</label>
        <select id="job-provider" className="dk-input" value={provider} onChange={set("provider")}>
          {props.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <label htmlFor="job-target">Target folder (optional, inside this workspace)</label>
        <input
          id="job-target"
          className="dk-input"
          maxLength={1000}
          value={form.target}
          onChange={set("target")}
        />
        <fieldset className="dk-limits">
          <legend>Limits (optional). Going past one pauses the run and asks you.</legend>
          <label htmlFor="job-cost">Cost, USD</label>
          <input
            id="job-cost"
            className="dk-input"
            inputMode="decimal"
            value={form.cost}
            onChange={set("cost")}
          />
          <label htmlFor="job-minutes">Time per run, minutes</label>
          <input
            id="job-minutes"
            className="dk-input"
            inputMode="decimal"
            value={form.minutes}
            onChange={set("minutes")}
          />
          <label htmlFor="job-files">Files changed</label>
          <input
            id="job-files"
            className="dk-input"
            inputMode="numeric"
            value={form.files}
            onChange={set("files")}
          />
        </fieldset>
        {error ? (
          <p className="dk-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="dk-actions">
          <button type="submit" className="dk-button dk-primary" disabled={props.creating}>
            {`Start ${singular.toLowerCase()}`}
          </button>
        </div>
      </form>
    </details>
  );
}

export type DiffState =
  | { status: "loading" }
  | { status: "running" }
  | { status: "none" }
  | { status: "error" }
  | { status: "ready"; diff: SandboxDiffView };

export function JobReview(props: {
  job: JobView;
  log: readonly JobLogEntryView[];
  logTotal: number;
  diff: DiffState;
  labels: JobLabels;
  busy: boolean;
  onBack: () => void;
  onAction: (action: JobAction) => void;
  onRequestChanges: (feedback: string) => void;
  onOpenApprovals: () => void;
}): ReactNode {
  const { job, labels } = props;
  const actions = jobActions(job.state);
  return (
    <section className="dk-review" aria-labelledby="review-title" data-job-id={job.id}>
      <button type="button" className="dk-button" onClick={props.onBack}>
        Back to queue
      </button>
      <h2 id="review-title">{job.title}</h2>
      <p>
        <span className={`dk-state dk-state-${job.state}`} data-testid="job-state">
          {stateLabel(job.state)}
        </span>
      </p>
      {job.limit_hit ? (
        <div className="dk-banner" role="status">
          <p>
            {`Paused at its ${LIMIT_LABELS[job.limit_hit.limit] ?? "limit"}: used ${formatLimitValue(job.limit_hit.limit, job.limit_hit.used)}, limit ${formatLimitValue(job.limit_hit.limit, job.limit_hit.allowed)}.`}
          </p>
          {job.pending_approval ? (
            <button type="button" className="dk-button" onClick={props.onOpenApprovals}>
              Decide in Approvals
            </button>
          ) : null}
        </div>
      ) : null}
      {job.error ? (
        <p className="dk-error" role="alert">
          {job.error}
        </p>
      ) : null}
      <dl className="dk-facts">
        <dt>{labels.sandbox.singular}</dt>
        <dd>{job.sandbox ? <code>{job.sandbox.path}</code> : "None"}</dd>
        {Object.entries(job.sandbox?.meta ?? {}).map(([k, v]) => (
          <Fact key={k} name={k} value={v} />
        ))}
        <dt>Cost</dt>
        <dd>
          {`${formatUsd(job.cost_total_usd)}${job.budget.max_cost_usd !== undefined ? ` of ${formatUsd(job.budget.max_cost_usd)}` : ""}`}
        </dd>
        <dt>Tokens</dt>
        <dd>{String(job.tokens_total)}</dd>
        {job.changes ? (
          <>
            <dt>Files changed</dt>
            <dd>{`${job.changes.files} (+${job.changes.additions} −${job.changes.deletions})`}</dd>
          </>
        ) : null}
        {job.model ? <Fact name="Model" value={job.model} /> : null}
      </dl>
      <details>
        <summary>Instructions</summary>
        <pre className="dk-pre">{job.instructions}</pre>
      </details>
      {job.last_run ? (
        <section aria-label="Agent summary">
          <h3>Agent summary</h3>
          {job.last_run.result ? (
            <pre className="dk-pre dk-summary">{job.last_run.result}</pre>
          ) : (
            <p className="dk-muted">{`The last run ended with ${job.last_run.outcome} and no summary.`}</p>
          )}
          {job.last_run.errors.length > 0 ? (
            <ul className="dk-list">
              {job.last_run.errors.map((e, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: errors are plain strings and may repeat
                <li key={i}>{e}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      <JobActions
        actions={actions}
        busy={props.busy}
        onAction={props.onAction}
        onRequestChanges={props.onRequestChanges}
      />
      <DiffSection diff={props.diff} />
      <section aria-label="Event log">
        <h3>Event log</h3>
        {props.log.length === 0 ? (
          <p className="dk-muted">Nothing logged yet.</p>
        ) : (
          <>
            {props.logTotal > props.log.length ? (
              <p className="dk-muted">{`Showing the last ${props.log.length} of ${props.logTotal}.`}</p>
            ) : null}
            <ol className="dk-log">
              {props.log.map((e, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: log lines have no id and never reorder
                <li key={i} className={`dk-log-${e.kind}`} data-kind={e.kind}>
                  <time dateTime={e.at}>{formatTime(e.at)}</time> <span>{describeLogEntry(e)}</span>
                </li>
              ))}
            </ol>
          </>
        )}
      </section>
    </section>
  );
}

function Fact(props: { name: string; value: string }): ReactNode {
  return (
    <>
      <dt>{props.name}</dt>
      <dd>
        <code>{props.value}</code>
      </dd>
    </>
  );
}

function JobActions(props: {
  actions: readonly (JobAction | "request-changes")[];
  busy: boolean;
  onAction: (action: JobAction) => void;
  onRequestChanges: (feedback: string) => void;
}): ReactNode {
  const [feedback, setFeedback] = useState("");
  if (props.actions.length === 0) return null;
  const labels: Record<JobAction, string> = {
    cancel: "Cancel",
    resume: "Resume",
    discard: "Discard",
    reject: "Reject and delete the work",
  };
  return (
    <section aria-label="Actions" className="dk-card">
      {props.actions.includes("request-changes") ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (feedback.trim().length === 0) return;
            props.onRequestChanges(feedback.trim());
            setFeedback("");
          }}
        >
          <label htmlFor="job-feedback">
            Request changes (the agent continues in the same session)
          </label>
          <textarea
            id="job-feedback"
            className="dk-input dk-textarea"
            rows={3}
            maxLength={20_000}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
          />
          <div className="dk-actions">
            <button
              type="submit"
              className="dk-button dk-primary"
              disabled={props.busy || feedback.trim().length === 0}
            >
              Send changes
            </button>
          </div>
        </form>
      ) : null}
      <div className="dk-actions">
        {props.actions
          .filter((a): a is JobAction => a !== "request-changes")
          .map((a) => (
            <button
              key={a}
              type="button"
              className={a === "reject" || a === "discard" ? "dk-button dk-danger" : "dk-button"}
              disabled={props.busy}
              onClick={() => props.onAction(a)}
            >
              {labels[a]}
            </button>
          ))}
      </div>
    </section>
  );
}

function DiffSection(props: { diff: DiffState }): ReactNode {
  const d = props.diff;
  return (
    <section aria-label="Changes">
      <h3>Changes</h3>
      {d.status === "loading" ? <p className="dk-muted">Loading…</p> : null}
      {d.status === "running" ? (
        <p className="dk-muted">Changes show here once the agent stops.</p>
      ) : null}
      {d.status === "none" ? <p className="dk-muted">There is no sandbox to show.</p> : null}
      {d.status === "error" ? (
        <p className="dk-error" role="alert">
          The changes could not be read.
        </p>
      ) : null}
      {d.status === "ready" ? <DiffView diff={d.diff} /> : null}
    </section>
  );
}

const STATUS_MARK: Record<string, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
};

export function DiffView(props: { diff: SandboxDiffView }): ReactNode {
  const { diff } = props;
  if (diff.files.length === 0) return <p className="dk-muted">No files changed.</p>;
  return (
    <>
      <ul className="dk-files" aria-label="Files changed">
        {diff.files.map((f) => (
          <li key={f.path} data-status={f.status}>
            <abbr title={f.status} className={`dk-file-${f.status}`}>
              {STATUS_MARK[f.status] ?? "?"}
            </abbr>{" "}
            <code>{f.from ? `${f.from} → ${f.path}` : f.path}</code>{" "}
            <span className="dk-muted">
              {f.additions === null ? "binary" : `+${f.additions} −${f.deletions ?? 0}`}
            </span>
          </li>
        ))}
      </ul>
      {diff.truncated ? (
        <p className="dk-muted">The patch is too large to show in full; it is cut off below.</p>
      ) : null}
      <figure className="dk-figure" aria-label="Patch">
        <pre className="dk-pre dk-diff">
          {diffLines(diff.patch).map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: patch lines are positional
            <span key={i} className={`dk-diff-line dk-diff-${l.kind}`}>
              {`${l.text}\n`}
            </span>
          ))}
        </pre>
      </figure>
    </>
  );
}
