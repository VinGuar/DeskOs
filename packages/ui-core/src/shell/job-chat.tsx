import { type ReactNode, useState } from "react";
import type { JobLogEntryView, JobView } from "../api/client.ts";
import { describeLogEntry, formatUsd, isActive, type JobLabels } from "./jobs.tsx";
import { formatTime } from "./views.tsx";

/**
 * Job chat (F13, M2b-T05): a job's event log as a live transcript on the
 * job screen, with a message box to the same agent session and a stop
 * button (cancel). In review a message sends the agent back to work; while
 * it works, the message waits and the agent reads it when its current run
 * ends. Agent output is shown as text only.
 */

export type TranscriptItem =
  /** The owner's turn: the job's instructions, or feedback sent later. */
  | { kind: "owner"; label: string; text: string; at: string | null }
  /** What the agent said. Untrusted. */
  | { kind: "agent"; text: string; at: string }
  /** A tool step, test step, denial, or error. */
  | {
      kind: "step";
      tone: "normal" | "muted" | "warn" | "error";
      text: string;
      at: string;
      entry: string;
    }
  /** A run started or stopped. */
  | { kind: "marker"; text: string; at: string };

/** A message the agent has not read yet: it arrives when its current run ends. */
export const WAITING_LABEL = "You (the agent reads this when it finishes its current step)";

/** Agent text kept per message. Longer messages are cut. */
const MAX_AGENT_TEXT = 20_000;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * The transcript for a job's log. `complete`: the log starts at the
 * beginning, so the instructions come first; otherwise earlier entries were
 * left out and the instructions are not repeated.
 */
export function transcriptItems(
  job: Pick<JobView, "instructions" | "created_at">,
  log: readonly JobLogEntryView[],
  complete: boolean,
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  if (complete) {
    items.push({
      kind: "owner",
      label: "Instructions",
      text: job.instructions,
      at: job.created_at,
    });
  }
  for (const entry of log) {
    const e = entry as Record<string, unknown>;
    const at = entry.at;
    switch (entry.kind) {
      case "feedback":
        items.push({
          kind: "owner",
          label: e.queued === true ? WAITING_LABEL : "You",
          text: str(e.text),
          at,
        });
        break;
      case "text": {
        const text = str(e.text);
        if (text.trim().length === 0) break;
        items.push({
          kind: "agent",
          text: text.length > MAX_AGENT_TEXT ? `${text.slice(0, MAX_AGENT_TEXT)}...` : text,
          at,
        });
        break;
      }
      case "started":
        // The agent has the waiting messages now.
        for (const item of items) {
          if (item.kind === "owner" && item.label === WAITING_LABEL) item.label = "You";
        }
        items.push({ kind: "marker", text: describeLogEntry(entry), at });
        break;
      case "finished":
        items.push({ kind: "marker", text: describeLogEntry(entry), at });
        break;
      case "tool_use":
      case "test_started":
        items.push({
          kind: "step",
          tone: "normal",
          text: describeLogEntry(entry),
          at,
          entry: entry.kind,
        });
        break;
      case "tool_result":
        // A finished tool is noise in a transcript; a failed one is not.
        if (e.is_error === true) {
          items.push({ kind: "step", tone: "error", text: "Tool failed", at, entry: entry.kind });
        }
        break;
      case "test_finished":
        items.push({
          kind: "step",
          tone: e.outcome === "passed" || e.aborted === true ? "normal" : "error",
          text: describeLogEntry(entry),
          at,
          entry: entry.kind,
        });
        break;
      case "denied":
        items.push({
          kind: "step",
          tone: "warn",
          text: describeLogEntry(entry),
          at,
          entry: entry.kind,
        });
        break;
      case "stderr":
        items.push({
          kind: "step",
          tone: "muted",
          text: describeLogEntry(entry),
          at,
          entry: entry.kind,
        });
        break;
      case "malformed":
      case "runner_error":
        items.push({
          kind: "step",
          tone: "error",
          text: describeLogEntry(entry),
          at,
          entry: entry.kind,
        });
        break;
      default:
        // Raw output and kinds this UI does not know stay in the event log only.
        break;
    }
  }
  return items;
}

const WORKING: Record<string, string> = {
  queued: "Waiting to start. ",
  starting: "The agent is starting. ",
  running: "The agent is working. ",
  needs_input: "Paused at a limit: decide in Approvals. ",
};

/**
 * `reply`: in review, a message sends the agent back. `working`: the agent is
 * at work; a message waits for it, and Stop cancels. `closed`: neither.
 */
export function replyMode(state: string): "reply" | "working" | "closed" {
  if (state === "review") return "reply";
  return isActive(state) || state === "needs_input" ? "working" : "closed";
}

export function JobTranscript(props: {
  job: JobView;
  log: readonly JobLogEntryView[];
  logTotal: number;
  labels: JobLabels;
  busy: boolean;
  /** A message to the agent: sent now in review, or waiting for it while it works. */
  onMessage: (text: string) => void;
  onStop: () => void;
}): ReactNode {
  const { job, labels } = props;
  const complete = props.logTotal <= props.log.length;
  const items = transcriptItems(job, props.log, complete);
  const mode = replyMode(job.state);
  const [feedback, setFeedback] = useState("");
  return (
    <section aria-label="Transcript" className="dk-transcript">
      <h3>Transcript</h3>
      {complete ? null : (
        <p className="dk-muted">{`Earlier entries are left out. Showing the last ${props.log.length} of ${props.logTotal}.`}</p>
      )}
      <ol className="dk-thread">
        {items.map((item, i) => {
          const time = item.at ? (
            <time className="dk-muted" dateTime={item.at}>
              {formatTime(item.at)}
            </time>
          ) : null;
          if (item.kind === "owner") {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: transcript items never reorder
              <li key={i} className="dk-msg dk-msg-user" data-role="user">
                <p className="dk-msg-meta">
                  {item.label} {time}
                </p>
                <p className="dk-msg-text">{item.text}</p>
              </li>
            );
          }
          if (item.kind === "agent") {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: transcript items never reorder
              <li key={i} className="dk-msg dk-msg-assistant" data-role="assistant">
                <p className="dk-msg-meta">Agent {time}</p>
                <p className="dk-msg-text">{item.text}</p>
              </li>
            );
          }
          if (item.kind === "marker") {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: transcript items never reorder
              <li key={i} className="dk-marker" data-role="marker">
                <span>{item.text}</span> {time}
              </li>
            );
          }
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: transcript items never reorder
              key={i}
              className={`dk-step dk-step-${item.tone}`}
              data-role="step"
              data-kind={item.entry}
            >
              <span>{item.text}</span>
            </li>
          );
        })}
      </ol>
      <p className="dk-muted" role="status">
        {`${WORKING[job.state] ?? ""}Cost so far ${formatUsd(job.cost_total_usd)}.`}
      </p>
      {mode === "closed" ? (
        <p className="dk-muted">{`The agent is done: this ${labels.job.singular.toLowerCase()} is ${job.state}.`}</p>
      ) : (
        <form
          className="dk-composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (feedback.trim().length === 0) return;
            props.onMessage(feedback.trim());
            setFeedback("");
          }}
        >
          <label htmlFor="job-feedback">
            {mode === "reply"
              ? "Message the agent: ask for changes and it continues in the same session"
              : "Message the agent: it reads this when it finishes its current step"}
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
              Send
            </button>
            {mode === "working" ? (
              <>
                <button
                  type="button"
                  className="dk-button dk-danger"
                  disabled={props.busy}
                  aria-describedby="job-stop-hint"
                  onClick={props.onStop}
                >
                  Stop
                </button>
                <span id="job-stop-hint" className="dk-muted">
                  {`Stop cancels the ${labels.job.singular.toLowerCase()} and deletes its work so far.`}
                </span>
              </>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );
}
