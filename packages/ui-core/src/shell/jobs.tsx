import { type FormEvent, type ReactNode, useState } from "react";
import type {
  DeliveryModeView,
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
    case "test_started":
      return clip(
        `Tests started: ${formatCommand(Array.isArray(e.command) ? e.command.map(String) : [])}`,
      );
    case "test_finished":
      return e.aborted === true
        ? "Tests stopped"
        : testOutcomeText(
            str(e.outcome),
            typeof e.exit_code === "number" ? e.exit_code : null,
            str(e.error),
          );
    default:
      return entry.kind;
  }
}

/** One line for a test result. */
export function testOutcomeText(outcome: string, exitCode: number | null, error = ""): string {
  switch (outcome) {
    case "passed":
      return "Tests passed";
    case "failed":
      return `Tests failed${exitCode === null ? "" : ` (exit code ${exitCode})`}`;
    case "timed_out":
      return "Tests ran out of time and were stopped";
    case "error":
      return clip(`Tests could not start${error ? `: ${error}` : ""}`);
    default:
      return `Tests: ${outcome}`;
  }
}

/**
 * Splits a command typed in one line into program and arguments, the way a
 * person reads it: spaces separate, double quotes group. No shell runs it;
 * nothing else is special. Null when a quote is left open.
 */
export function parseCommandLine(text: string): string[] | null {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quoted) return null;
  if (started) out.push(current);
  return out;
}

/** A command for display, quoting arguments that need it. */
export function formatCommand(argv: readonly string[]): string {
  return argv.map((a) => (a === "" || /[\s"]/.test(a) ? `"${a}"` : a)).join(" ");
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
  /** Empty: the workspace default. */
  tests?: string;
  noTests?: boolean;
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
  let testCommand: string[] | undefined;
  if (form.noTests) testCommand = [];
  else if (form.tests?.trim()) {
    const parsed = parseCommandLine(form.tests.trim());
    if (parsed === null) return { ok: false, error: "The test command has an unclosed quote." };
    if (!parsed[0]) return { ok: false, error: "The test command needs a program name." };
    testCommand = parsed;
  }
  return {
    ok: true,
    input: {
      title,
      instructions,
      provider: form.provider,
      ...(target ? { target } : {}),
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
      ...(testCommand ? { test_command: testCommand } : {}),
    },
  };
}

export function QueueView(props: {
  jobs: readonly JobView[];
  providers: readonly SandboxProviderView[];
  /** The workspace's test command, shown as the default. */
  defaultTestCommand?: readonly string[] | null;
  labels: JobLabels;
  creating: boolean;
  newJobOpen: boolean;
  onNewJobToggle: (open: boolean) => void;
  onCreate: (input: NewJobInput) => void;
  onOpen: (id: string) => void;
  /** Fills the new job form, for example from an Ask proposal. A new `seq` refills it. */
  prefill?: JobPrefill | null;
}): ReactNode {
  const { labels } = props;
  return (
    <section aria-label="Queue" className="dk-queue">
      <NewJobForm
        key={props.prefill?.seq ?? 0}
        prefill={props.prefill ?? null}
        providers={props.providers}
        defaultTestCommand={props.defaultTestCommand ?? null}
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

/** A filled-in new job form. Nothing is created until the owner submits it. */
export interface JobPrefill {
  title: string;
  instructions: string;
  seq: number;
}

function NewJobForm(props: {
  prefill: JobPrefill | null;
  providers: readonly SandboxProviderView[];
  defaultTestCommand: readonly string[] | null;
  labels: JobLabels;
  creating: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  onCreate: (input: NewJobInput) => void;
}): ReactNode {
  const [form, setForm] = useState({
    title: props.prefill?.title.slice(0, 200) ?? "",
    instructions: props.prefill?.instructions.slice(0, 20_000) ?? "",
    provider: "",
    target: "",
    cost: "",
    minutes: "",
    files: "",
    tests: "",
  });
  const [noTests, setNoTests] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const provider = form.provider || props.providers[0]?.id || "";
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const built = newJobFromForm({ ...form, provider, noTests });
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
        <label htmlFor="job-tests">Test command, run after the agent finishes (optional)</label>
        <input
          id="job-tests"
          className="dk-input dk-mono"
          maxLength={4000}
          disabled={noTests}
          placeholder={props.defaultTestCommand ? formatCommand(props.defaultTestCommand) : ""}
          aria-describedby="job-tests-hint"
          value={form.tests}
          onChange={set("tests")}
        />
        <p id="job-tests-hint" className="dk-muted">
          {props.defaultTestCommand
            ? `Leave empty to use this workspace's: ${formatCommand(props.defaultTestCommand)}`
            : "This workspace has no default. Runs as a program and its arguments, not through a shell."}
        </p>
        <label className="dk-check">
          <input type="checkbox" checked={noTests} onChange={(e) => setNoTests(e.target.checked)} />{" "}
          Run no tests
        </label>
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
  /** Delivery modes for a job in review; empty when approving only marks it approved. */
  modes?: readonly DeliveryModeView[];
  onApprove?: (mode: string | undefined) => void;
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
      <TestsSection job={job} log={props.log} />
      <ApproveSection
        job={job}
        modes={props.modes ?? []}
        busy={props.busy}
        onApprove={props.onApprove ?? (() => {})}
        onOpenApprovals={props.onOpenApprovals}
      />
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

/**
 * Approve only asks (F1 AC4): it puts a request in Approvals naming exactly
 * what will be delivered, and nothing moves until the owner approves it there.
 */
function ApproveSection(props: {
  job: JobView;
  modes: readonly DeliveryModeView[];
  busy: boolean;
  onApprove: (mode: string | undefined) => void;
  onOpenApprovals: () => void;
}): ReactNode {
  const { job, modes } = props;
  const [picked, setPicked] = useState<string>("");
  if (job.delivered) {
    return (
      <section aria-label="Approval" className="dk-card">
        <p data-testid="delivered">{`Approved. ${job.delivered.summary}`}</p>
      </section>
    );
  }
  if (job.delivery) {
    return (
      <section aria-label="Approval" className="dk-banner" role="status">
        <p>{`Waiting for your decision in Approvals: ${job.delivery.summary}`}</p>
        <button type="button" className="dk-button" onClick={props.onOpenApprovals}>
          Decide in Approvals
        </button>
      </section>
    );
  }
  if (job.state !== "review") return null;
  const mode = picked || modes[0]?.id;
  const chosen = modes.find((m) => m.id === mode);
  return (
    <section aria-label="Approval" className="dk-card">
      {modes.length > 1 ? (
        <>
          <label htmlFor="job-delivery">When approved</label>
          <select
            id="job-delivery"
            className="dk-input"
            value={mode}
            onChange={(e) => setPicked(e.target.value)}
          >
            {modes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </>
      ) : null}
      <p className="dk-muted">
        {chosen
          ? `Approving asks you to confirm in Approvals, then: ${chosen.label}.`
          : "Approving asks you to confirm in Approvals, then marks it approved. The work stays where it is."}
      </p>
      <div className="dk-actions">
        <button
          type="button"
          className="dk-button dk-primary"
          disabled={props.busy}
          onClick={() => props.onApprove(chosen?.id)}
        >
          Approve
        </button>
      </div>
    </section>
  );
}

/** Latest test output from the log, if it is in the part that was loaded. */
function lastTestEntry(log: readonly JobLogEntryView[]): Record<string, unknown> | null {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i] as JobLogEntryView;
    if (e.kind === "test_finished" || e.kind === "test_started")
      return e as Record<string, unknown>;
    if (e.kind === "started") return null;
  }
  return null;
}

function TestsSection(props: { job: JobView; log: readonly JobLogEntryView[] }): ReactNode {
  const { job } = props;
  const entry = lastTestEntry(props.log);
  const running = entry?.kind === "test_started" && isActive(job.state);
  // While a new run is under way, the last result is about older work.
  const run = isActive(job.state) ? undefined : job.test_run;
  if (!run && !running) {
    if (job.state !== "review") return null;
    return (
      <section aria-label="Tests">
        <h3>Tests</h3>
        <p className="dk-muted">No tests ran for this run.</p>
      </section>
    );
  }
  const finished = entry?.kind === "test_finished" ? entry : null;
  const stdout = str(finished?.stdout);
  const stderr = str(finished?.stderr);
  return (
    <section aria-label="Tests">
      <h3>Tests</h3>
      {running ? (
        <p className="dk-muted">Tests are running.</p>
      ) : run ? (
        <>
          <p>
            <span className={`dk-test dk-test-${run.outcome}`} data-testid="test-outcome">
              {testOutcomeText(run.outcome, run.exit_code, run.error ?? "")}
            </span>
            <span className="dk-muted">{` in ${(run.duration_ms / 1000).toFixed(1)} s`}</span>
          </p>
          <p>
            <code>{formatCommand(run.command)}</code>
          </p>
          {finished?.truncated === true ? (
            <p className="dk-muted">The output was long; only its end is kept.</p>
          ) : null}
          {stdout ? (
            <details open={run.outcome !== "passed"}>
              <summary>Output</summary>
              <pre className="dk-pre dk-output">{stdout}</pre>
            </details>
          ) : null}
          {stderr ? (
            <details open={run.outcome !== "passed"}>
              <summary>Error output</summary>
              <pre className="dk-pre dk-output">{stderr}</pre>
            </details>
          ) : null}
        </>
      ) : null}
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
