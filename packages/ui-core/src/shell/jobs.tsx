import { type ReactNode, useEffect, useRef, useState } from "react";
import type {
  DeliveryModeView,
  JobAction,
  JobLogEntryView,
  JobView,
  SandboxDiffView,
  Vocabulary,
} from "../api/client.ts";
import {
  count,
  formatClock,
  formatRelative,
  formatTime,
  formatUsd,
  withArticle,
} from "./format.ts";
import { Icon, type IconName } from "./icons.tsx";
import { JobConversation } from "./job-chat.tsx";
import {
  followUpText,
  formatCommand,
  isActive,
  jobActions,
  limitText,
  needsOwner,
  outcomeText,
  stateLabel,
  testOutcomeText,
} from "./job-state.ts";
import { Markdown } from "./markdown.tsx";
import { describeTool } from "./steps.ts";
import { EmptyState, JobState, PageHeader, Spinner, TabPanel, Tabs } from "./ui.tsx";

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
export function describeLogEntry(entry: JobLogEntryView, root?: string): string {
  const e = entry as Record<string, unknown>;
  switch (entry.kind) {
    case "started":
      return `Agent started${str(e.model) ? ` (${str(e.model)})` : ""}`;
    case "text":
      return clip(str(e.text));
    case "tool_use": {
      const s = describeTool(str(e.tool), e.input, root);
      return clip(s.target ? `${s.verb} ${s.target}` : s.verb);
    }
    case "tool_result":
      return e.is_error === true ? "Tool failed" : "Tool finished";
    case "denied": {
      const s = describeTool(str(e.tool), e.input, root);
      return clip(`Blocked: ${s.target ? `${s.verb} ${s.target}` : s.verb}`);
    }
    case "stderr":
      return clip(str(e.text));
    case "feedback":
      return clip(`You: ${str(e.text)}`);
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

interface JobGroup {
  id: string;
  label: string;
  jobs: JobView[];
}

/** Waiting on the owner first, then working, then done. Order within each is kept. */
export function groupJobs(jobs: readonly JobView[]): JobGroup[] {
  const groups: JobGroup[] = [
    { id: "owner", label: "Needs you", jobs: [] },
    { id: "active", label: "In progress", jobs: [] },
    { id: "done", label: "Finished", jobs: [] },
  ];
  for (const j of jobs) {
    const g = needsOwner(j.state) ? groups[0] : isActive(j.state) ? groups[1] : groups[2];
    g?.jobs.push(j);
  }
  return groups.filter((g) => g.jobs.length > 0);
}

/** "+12 −3" in color, or nothing. */
function ChangeStat(props: { additions: number; deletions: number }): ReactNode {
  return (
    <span className="dk-stat">
      <span className="dk-add">{`+${props.additions}`}</span>{" "}
      <span className="dk-del">{`−${props.deletions}`}</span>
    </span>
  );
}

/**
 * Every job and where it stands. Jobs are made on Home (turn on Agent and
 * describe the task), not here: there is no form to fill in.
 */
export function JobsView(props: {
  jobs: readonly JobView[];
  labels: JobLabels;
  onOpen: (id: string) => void;
  onHome: () => void;
}): ReactNode {
  const { labels } = props;
  const plural = labels.job.plural;
  const job = labels.job.singular.toLowerCase();
  const groups = groupJobs(props.jobs);
  return (
    <section className="dk-page" aria-labelledby="jobs-title">
      <PageHeader
        id="jobs-title"
        title={plural}
        subtitle={`Work you handed to an agent. Each runs in its own ${labels.sandbox.singular.toLowerCase()} and waits for your review.`}
      />
      {props.jobs.length === 0 ? (
        <EmptyState
          icon="jobs"
          title={`No ${plural.toLowerCase()} yet`}
          action={
            <button type="button" className="dk-btn dk-btn-primary" onClick={props.onHome}>
              Go to Home
            </button>
          }
        >
          {`On Home, turn on Agent and describe the task. The assistant drafts ${withArticle(job)} for you to start.`}
        </EmptyState>
      ) : (
        <div className="dk-table-card">
          <table className="dk-table" aria-label={plural}>
            <thead>
              <tr>
                <th scope="col" className="dk-col-title">
                  Title
                </th>
                <th scope="col">Status</th>
                <th scope="col" className="dk-num">
                  Changes
                </th>
                <th scope="col" className="dk-num">
                  Cost
                </th>
                <th scope="col" className="dk-num">
                  Updated
                </th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.id}>
                <tr className="dk-group">
                  <th scope="rowgroup" colSpan={5}>
                    {g.label}
                    <span className="dk-count">{g.jobs.length}</span>
                  </th>
                </tr>
                {g.jobs.map((j) => (
                  <tr
                    key={j.id}
                    data-job-id={j.id}
                    data-state={j.state}
                    // The title button is the keyboard path; a row click only widens the mouse target.
                    onClick={() => props.onOpen(j.id)}
                  >
                    <td>
                      <button
                        type="button"
                        className="dk-cell-title"
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onOpen(j.id);
                        }}
                      >
                        {j.title}
                      </button>
                    </td>
                    <td>
                      <JobState state={j.state} />
                    </td>
                    <td className="dk-num">
                      {j.changes && j.changes.files > 0 ? (
                        <span className="dk-quiet">
                          {`${count(j.changes.files, "file", "files")} `}
                          <ChangeStat
                            additions={j.changes.additions}
                            deletions={j.changes.deletions}
                          />
                        </span>
                      ) : null}
                    </td>
                    <td className="dk-num">{formatUsd(j.cost_total_usd)}</td>
                    <td className="dk-num">
                      <time
                        className="dk-quiet"
                        dateTime={j.updated_at}
                        title={formatTime(j.updated_at)}
                      >
                        {formatRelative(j.updated_at)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </section>
  );
}

export type DiffState =
  | { status: "loading" }
  | { status: "running" }
  | { status: "none" }
  | { status: "error" }
  | { status: "ready"; diff: SandboxDiffView };

export type JobTab = "conversation" | "changes" | "details";

export interface JobPageProps {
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
  /** The job chat: a message to the agent. */
  onMessage: (text: string) => void;
  onOpenApprovals: () => void;
  /** The tab shown first. */
  tab?: JobTab;
}

/** One job: where it stands, what to do next, and its conversation, changes, and details. */
export function JobPage(props: JobPageProps): ReactNode {
  const { job, labels } = props;
  const [tab, setTab] = useState<JobTab>(props.tab ?? "conversation");
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const [focusAsk, setFocusAsk] = useState(0);
  useEffect(() => {
    if (focusAsk > 0) composer.current?.focus();
  }, [focusAsk]);
  const files = props.diff.status === "ready" ? props.diff.diff.files.length : job.changes?.files;
  const budget = job.budget.max_cost_usd;
  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="job-title" data-job-id={job.id}>
      <header className="dk-job-head">
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-back"
          onClick={props.onBack}
        >
          <Icon name="back" />
          {`All ${labels.job.plural.toLowerCase()}`}
        </button>
        <h1 id="job-title" className="dk-job-title">
          {job.title}
        </h1>
        <div className="dk-job-meta">
          <JobState state={job.state} testId="job-state" />
          <span>
            {budget !== undefined
              ? `${formatUsd(job.cost_total_usd)} of ${formatUsd(budget)}`
              : formatUsd(job.cost_total_usd)}
          </span>
          {job.model ? <span>{job.model}</span> : null}
          <span>
            {"Updated "}
            <time dateTime={job.updated_at} title={formatTime(job.updated_at)}>
              {formatRelative(job.updated_at)}
            </time>
          </span>
        </div>
      </header>
      <StatusCard
        job={job}
        labels={labels}
        modes={props.modes ?? []}
        busy={props.busy}
        onAction={props.onAction}
        onApprove={props.onApprove ?? (() => {})}
        onOpenApprovals={props.onOpenApprovals}
        onRequestChanges={() => {
          setTab("conversation");
          setFocusAsk((n) => n + 1);
        }}
      />
      {job.error && job.state !== "failed" ? (
        <p className="dk-callout dk-job-error" data-tone="danger" role="alert">
          <Icon name="alert" />
          <span>{job.error}</span>
        </p>
      ) : null}
      <Tabs
        id="job"
        label={labels.job.singular}
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "conversation", label: "Conversation" },
          {
            id: "changes",
            label: "Changes",
            ...(files !== undefined && files > 0 ? { badge: String(files) } : {}),
          },
          { id: "details", label: "Details" },
        ]}
      />
      <TabPanel id="job" tab={tab}>
        {tab === "conversation" ? (
          <JobConversation
            job={job}
            log={props.log}
            logTotal={props.logTotal}
            jobWord={labels.job.singular}
            busy={props.busy}
            onMessage={props.onMessage}
            inputRef={composer}
          />
        ) : tab === "changes" ? (
          <ChangesTab diff={props.diff} labels={labels} />
        ) : (
          <DetailsTab job={job} log={props.log} logTotal={props.logTotal} labels={labels} />
        )}
      </TabPanel>
    </section>
  );
}

interface CardSpec {
  tone?: "review" | "ok" | "attention" | "danger";
  icon: IconName | "spinner";
  title: string;
  detail?: ReactNode;
}

function cardSpec(job: JobView, labels: JobLabels): CardSpec {
  const sandbox = labels.sandbox.singular.toLowerCase();
  const safe = `It works in a ${sandbox}. Nothing lands until you approve it.`;
  switch (job.state) {
    case "queued":
      return { icon: "clock", title: "Waiting to start", detail: safe };
    case "starting":
      return { icon: "spinner", title: "Starting the agent", detail: safe };
    case "running":
      return { icon: "spinner", title: "The agent is working", detail: safe };
    case "needs_input":
      return {
        tone: "attention",
        icon: "pause",
        title: "Paused at a limit",
        detail: job.limit_hit ? limitText(job.limit_hit) : "It needs your decision to go on.",
      };
    case "review":
      return job.delivery
        ? {
            tone: "attention",
            icon: "clock",
            title: "Waiting for your decision in Approvals",
            detail: job.delivery.summary,
          }
        : {
            tone: "review",
            icon: "checkCircle",
            title: "Ready for review",
            detail: "Look over the changes, then approve them or ask for changes.",
          };
    case "approved":
      return {
        tone: "ok",
        icon: "check",
        title: "Approved",
        detail: job.delivered ? (
          <span data-testid="delivered">{job.delivered.summary}</span>
        ) : (
          "The work stays where it is."
        ),
      };
    case "rejected":
      return { icon: "xCircle", title: "Rejected", detail: "Its work was deleted." };
    case "cancelled":
      return { icon: "stop", title: "Stopped", detail: "You stopped it. Its work was deleted." };
    case "failed":
      return {
        tone: "danger",
        icon: "alert",
        title: "Failed",
        detail: job.error ?? "Something went wrong. See the details.",
      };
    case "interrupted":
      return {
        tone: "attention",
        icon: "pause",
        title: "Interrupted",
        detail:
          "DeskOS stopped while the agent was working. Resume to go on where it left off, or discard the work.",
      };
    default:
      return { icon: "info", title: stateLabel(job.state) };
  }
}

const CONFIRM: Partial<Record<JobAction, { question: string; yes: string; no: string }>> = {
  cancel: { question: "Stop and delete its work?", yes: "Stop and delete", no: "Keep going" },
  reject: { question: "Reject and delete the work?", yes: "Reject and delete", no: "Cancel" },
  discard: { question: "Discard the work?", yes: "Discard", no: "Cancel" },
};

/**
 * Where the job stands and the next step. Approve only asks (F1 AC4): it puts
 * a request in Approvals naming exactly what will be delivered, and nothing
 * moves until the owner approves it there. Stop, reject, and discard delete
 * work, so each asks once more first.
 */
function StatusCard(props: {
  job: JobView;
  labels: JobLabels;
  modes: readonly DeliveryModeView[];
  busy: boolean;
  onAction: (action: JobAction) => void;
  onApprove: (mode: string | undefined) => void;
  onOpenApprovals: () => void;
  onRequestChanges: () => void;
}): ReactNode {
  const { job, modes, busy } = props;
  const [confirm, setConfirm] = useState<JobAction | null>(null);
  const [picked, setPicked] = useState("");
  const spec = cardSpec(job, props.labels);
  const allowed = jobActions(job.state);
  const followUp = job.state === "approved" ? followUpText(job.follow_up) : null;
  const reviewing = job.state === "review" && !job.delivery;
  const mode = picked || modes[0]?.id;
  const chosen = modes.find((m) => m.id === mode);
  const ask = confirm !== null && allowed.includes(confirm) ? CONFIRM[confirm] : undefined;

  let actions: ReactNode = null;
  if (ask && confirm !== null) {
    actions = (
      <>
        <span className="dk-confirm-text">{ask.question}</span>
        <button type="button" className="dk-btn" onClick={() => setConfirm(null)}>
          {ask.no}
        </button>
        <button
          type="button"
          className="dk-btn dk-btn-danger-solid"
          disabled={busy}
          onClick={() => {
            setConfirm(null);
            props.onAction(confirm);
          }}
        >
          {ask.yes}
        </button>
      </>
    );
  } else if (reviewing) {
    actions = (
      <>
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-danger"
          disabled={busy}
          onClick={() => setConfirm("reject")}
        >
          Reject
        </button>
        <button type="button" className="dk-btn" disabled={busy} onClick={props.onRequestChanges}>
          Request changes
        </button>
        {modes.length > 1 ? (
          <>
            <label htmlFor="job-delivery" className="dk-visually-hidden">
              When approved
            </label>
            <select
              id="job-delivery"
              className="dk-input dk-input-sm"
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
        <button
          type="button"
          className="dk-btn dk-btn-primary"
          disabled={busy}
          onClick={() => props.onApprove(chosen?.id)}
        >
          <Icon name="check" />
          Approve
        </button>
      </>
    );
  } else {
    const buttons: ReactNode[] = [];
    if (job.pending_approval || job.delivery || followUp?.waiting) {
      buttons.push(
        <button key="approvals" type="button" className="dk-btn" onClick={props.onOpenApprovals}>
          Decide in Approvals
        </button>,
      );
    }
    if (allowed.includes("discard")) {
      buttons.push(
        <button
          key="discard"
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-danger"
          disabled={busy}
          onClick={() => setConfirm("discard")}
        >
          Discard
        </button>,
      );
    }
    if (allowed.includes("resume")) {
      buttons.push(
        <button
          key="resume"
          type="button"
          className="dk-btn dk-btn-primary"
          disabled={busy}
          onClick={() => props.onAction("resume")}
        >
          <Icon name="play" />
          Resume
        </button>,
      );
    }
    if (allowed.includes("cancel")) {
      buttons.push(
        <button
          key="cancel"
          type="button"
          className="dk-btn"
          disabled={busy}
          onClick={() => setConfirm("cancel")}
        >
          <Icon name="stop" />
          Stop
        </button>,
      );
    }
    actions = buttons.length > 0 ? buttons : null;
  }

  return (
    <section
      className="dk-status-card"
      aria-label="Status"
      {...(spec.tone ? { "data-tone": spec.tone } : {})}
    >
      <span className="dk-status-icon" aria-hidden="true">
        {spec.icon === "spinner" ? <Spinner /> : <Icon name={spec.icon} />}
      </span>
      <div className="dk-status-text">
        <p className="dk-status-title">{spec.title}</p>
        {spec.detail ? <p className="dk-status-detail">{spec.detail}</p> : null}
        {followUp ? (
          <p className="dk-status-detail" data-testid="follow-up">
            {followUp.text}
            {followUp.url ? (
              <>
                <br />
                <a href={followUp.url} target="_blank" rel="noopener noreferrer">
                  {followUp.url}
                </a>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
      {actions ? <div className="dk-status-actions">{actions}</div> : null}
      {reviewing && !ask ? (
        <p className="dk-status-note">
          {chosen
            ? `Approving asks you to confirm in Approvals, then: ${chosen.label}.${chosen.next ? ` ${chosen.next}` : ""}`
            : "Approving asks you to confirm in Approvals, then marks it approved. The work stays where it is."}
        </p>
      ) : null}
    </section>
  );
}

function ChangesTab(props: { diff: DiffState; labels: JobLabels }): ReactNode {
  const d = props.diff;
  switch (d.status) {
    case "loading":
      return <p className="dk-muted">Loading…</p>;
    case "running":
      return (
        <EmptyState icon="clock" title="Changes show here once the agent stops">
          The agent is still editing its copy.
        </EmptyState>
      );
    case "none":
      return (
        <EmptyState
          icon="file"
          title={`There is no ${props.labels.sandbox.singular.toLowerCase()} to show`}
        />
      );
    case "error":
      return (
        <p className="dk-callout" data-tone="danger" role="alert">
          <Icon name="alert" />
          <span>The changes could not be read.</span>
        </p>
      );
    case "ready":
      return <DiffView diff={d.diff} />;
    default:
      return null;
  }
}

const STATUS_MARK: Record<string, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
};

export function DiffView(props: { diff: SandboxDiffView }): ReactNode {
  const { diff } = props;
  if (diff.files.length === 0) return <EmptyState icon="file" title="No files changed" />;
  let additions = 0;
  let deletions = 0;
  for (const f of diff.files) {
    additions += f.additions ?? 0;
    deletions += f.deletions ?? 0;
  }
  return (
    <div className="dk-changes">
      <p className="dk-changes-sum">
        <span>{`${count(diff.files.length, "file", "files")} changed`}</span>
        <ChangeStat additions={additions} deletions={deletions} />
      </p>
      <ul className="dk-files" aria-label="Files changed">
        {diff.files.map((f) => (
          <li key={f.path} className="dk-file" data-status={f.status}>
            <abbr title={f.status} className="dk-file-mark">
              {STATUS_MARK[f.status] ?? "?"}
            </abbr>
            <span className="dk-file-path">{f.from ? `${f.from} → ${f.path}` : f.path}</span>
            {f.additions === null ? (
              <span className="dk-quiet dk-small">binary</span>
            ) : (
              <ChangeStat additions={f.additions} deletions={f.deletions ?? 0} />
            )}
          </li>
        ))}
      </ul>
      {diff.truncated ? (
        <p className="dk-muted dk-small">
          The patch is too large to show in full; it is cut off below.
        </p>
      ) : null}
      <figure className="dk-figure" aria-label="Patch">
        <pre className="dk-diff">
          <code className="dk-diff-code">
            {diffLines(diff.patch).map((l, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: patch lines are positional
              <span key={i} className={`dk-diff-line dk-diff-${l.kind}`}>
                {`${l.text}\n`}
              </span>
            ))}
          </code>
        </pre>
      </figure>
    </div>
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
      <section aria-label="Tests" className="dk-section">
        <h2 className="dk-section-title">Tests</h2>
        <p className="dk-muted">No tests ran for this run.</p>
      </section>
    );
  }
  const finished = entry?.kind === "test_finished" ? entry : null;
  const stdout = str(finished?.stdout);
  const stderr = str(finished?.stderr);
  return (
    <section aria-label="Tests" className="dk-section">
      <h2 className="dk-section-title">Tests</h2>
      {running ? (
        <p className="dk-test-result">
          <Spinner />
          Tests are running.
        </p>
      ) : run ? (
        <>
          <p className="dk-test-result">
            <span
              className="dk-pill"
              data-tone={
                run.outcome === "passed" ? "ok" : run.outcome === "failed" ? "danger" : "neutral"
              }
              data-testid="test-outcome"
            >
              {testOutcomeText(run.outcome, run.exit_code, run.error ?? "")}
            </span>
            <code>{formatCommand(run.command)}</code>
            <span className="dk-muted">{`${(run.duration_ms / 1000).toFixed(1)} s`}</span>
          </p>
          {finished?.truncated === true ? (
            <p className="dk-muted dk-small">The output was long; only its end is kept.</p>
          ) : null}
          {stdout ? (
            <details className="dk-disclosure" open={run.outcome !== "passed"}>
              <summary>
                <Icon name="chevronRight" />
                Output
              </summary>
              <pre className="dk-pre">{stdout}</pre>
            </details>
          ) : null}
          {stderr ? (
            <details className="dk-disclosure" open={run.outcome !== "passed"}>
              <summary>
                <Icon name="chevronRight" />
                Error output
              </summary>
              <pre className="dk-pre">{stderr}</pre>
            </details>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function DetailsTab(props: {
  job: JobView;
  log: readonly JobLogEntryView[];
  logTotal: number;
  labels: JobLabels;
}): ReactNode {
  const { job, labels } = props;
  const root = job.sandbox?.path;
  return (
    <div className="dk-details">
      {job.last_run ? (
        <section aria-label="Agent summary" className="dk-section">
          <h2 className="dk-section-title">Agent summary</h2>
          {job.last_run.result ? (
            <Markdown className="dk-summary" text={job.last_run.result} />
          ) : (
            <p className="dk-muted">{`The last run ended (${outcomeText(job.last_run.outcome).toLowerCase()}) with no summary.`}</p>
          )}
          {job.last_run.errors.length > 0 ? (
            <ul className="dk-errors">
              {job.last_run.errors.map((e, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: errors are plain strings and may repeat
                <li key={i}>{e}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      <TestsSection job={job} log={props.log} />
      <section aria-label="Details" className="dk-section">
        <h2 className="dk-section-title">Details</h2>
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
          <dd>{job.tokens_total.toLocaleString()}</dd>
          {job.changes ? (
            <>
              <dt>Files changed</dt>
              <dd>{`${job.changes.files} (+${job.changes.additions} −${job.changes.deletions})`}</dd>
            </>
          ) : null}
          {job.model ? <Fact name="Model" value={job.model} /> : null}
          <dt>Created</dt>
          <dd>
            <time dateTime={job.created_at}>{formatTime(job.created_at)}</time>
          </dd>
        </dl>
      </section>
      <section aria-label="Instructions" className="dk-section">
        <h2 className="dk-section-title">Instructions</h2>
        <Markdown className="dk-card dk-instructions" text={job.instructions} />
      </section>
      <section aria-label="Event log" className="dk-section">
        <details className="dk-disclosure">
          <summary>
            <Icon name="chevronRight" />
            {`Event log (${props.logTotal})`}
          </summary>
          {props.log.length === 0 ? (
            <p className="dk-muted">Nothing logged yet.</p>
          ) : (
            <>
              {props.logTotal > props.log.length ? (
                <p className="dk-muted dk-small">{`Showing the last ${props.log.length} of ${props.logTotal}.`}</p>
              ) : null}
              <ol className="dk-log">
                {props.log.map((e, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: log lines have no id and never reorder
                  <li key={i} data-kind={e.kind}>
                    <time dateTime={e.at}>{formatClock(e.at)}</time>
                    <span>{describeLogEntry(e, root)}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </details>
      </section>
    </div>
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
