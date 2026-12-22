import { type ReactNode, type RefObject, useState } from "react";
import type { JobLogEntryView, JobView } from "../api/client.ts";
import { formatClock, formatUsd } from "./format.ts";
import { Icon } from "./icons.tsx";
import { formatCommand, isActive, outcomeText, replyMode, testOutcomeText } from "./job-state.ts";
import { Markdown } from "./markdown.tsx";
import { describeTool, type StepKind, stepsSummary, type ToolStep } from "./steps.ts";
import { Spinner } from "./ui.tsx";

/**
 * Job chat (F13, M2b-T05): a job's event log as a conversation on the job
 * page, with a message box to the same agent session. In review a message
 * sends the agent back to work; while it works, the message waits and the
 * agent reads it when its current run ends. Agent output is untrusted: it is
 * shown as text and Markdown built from React elements, never as HTML.
 */

export type StepStatus = "pending" | "done" | "failed" | "blocked";

export interface StepItem {
  step: ToolStep;
  status: StepStatus;
  /** The tool call id, to match its result. */
  id: string | null;
  /** The tool and input as sent, to match a denial (which has no id). */
  call: string;
  /** Warnings the agent printed are quieter than its steps. */
  quiet?: boolean;
}

export type TranscriptItem =
  /** The owner's turn: the job's instructions, or a message sent later. */
  | { kind: "owner"; label: string; text: string; at: string | null; waiting: boolean }
  /** What the agent said. Untrusted. */
  | { kind: "agent"; text: string; at: string }
  /** Tool steps in a row, shown folded under one line. */
  | { kind: "steps"; steps: StepItem[]; at: string }
  /** The workspace test command, run by DeskOS after the agent stops. */
  | {
      kind: "tests";
      status: "running" | "passed" | "failed" | "stopped";
      text: string;
      command: string;
      at: string;
    }
  /** A run of the agent began. */
  | { kind: "run"; text: string; model: string; at: string }
  /** A run of the agent ended. */
  | { kind: "end"; text: string; failed: boolean; at: string }
  /** Something went wrong around the agent. */
  | { kind: "notice"; text: string; at: string };

/** A message the agent has not read yet: it arrives when its current run ends. */
export const WAITING_LABEL = "Waiting for the current run to end";

/** Agent text kept per message. Longer messages are cut. */
const MAX_AGENT_TEXT = 20_000;
const MAX_NOTICE = 600;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function callKey(tool: string, input: unknown): string {
  try {
    return `${tool} ${JSON.stringify(input ?? null)}`;
  } catch {
    return tool;
  }
}

/**
 * The conversation for a job's log. `complete`: the log starts at the
 * beginning, so the instructions come first; otherwise earlier entries were
 * left out and the instructions are not repeated. `root`: the sandbox
 * folder, so paths show from there.
 */
export function transcriptItems(
  job: Pick<JobView, "instructions" | "created_at">,
  log: readonly JobLogEntryView[],
  complete: boolean,
  root?: string,
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  if (complete) {
    items.push({
      kind: "owner",
      label: "Instructions",
      text: job.instructions,
      at: job.created_at,
      waiting: false,
    });
  }
  // Steps of the current run, for matching results and denials.
  let runSteps: StepItem[] = [];
  let runs = 0;
  const group = (at: string): StepItem[] => {
    const last = items.at(-1);
    if (last?.kind === "steps") return last.steps;
    const steps: StepItem[] = [];
    items.push({ kind: "steps", steps, at });
    return steps;
  };
  for (const entry of log) {
    const e = entry as Record<string, unknown>;
    const at = entry.at;
    switch (entry.kind) {
      case "feedback": {
        const waiting = e.queued === true;
        items.push({
          kind: "owner",
          label: waiting ? WAITING_LABEL : "You",
          text: str(e.text),
          at,
          waiting,
        });
        break;
      }
      case "text": {
        const text = str(e.text);
        if (text.trim().length === 0) break;
        items.push({ kind: "agent", text: clip(text, MAX_AGENT_TEXT), at });
        break;
      }
      case "started": {
        runs++;
        runSteps = [];
        // The agent has the waiting messages now.
        for (const item of items) {
          if (item.kind === "owner" && item.waiting) {
            item.waiting = false;
            item.label = "You";
          }
        }
        items.push({
          kind: "run",
          text: complete && runs === 1 ? "Agent started" : "Agent continued",
          model: str(e.model),
          at,
        });
        break;
      }
      case "finished": {
        for (const s of runSteps) if (s.status === "pending") s.status = "done";
        const outcome = str(e.outcome);
        const cost = typeof e.cost_usd === "number" ? ` · ${formatUsd(e.cost_usd)}` : "";
        items.push({
          kind: "end",
          text: `${outcomeText(outcome)}${cost}`,
          failed: outcome !== "success" && outcome !== "cancelled",
          at,
        });
        break;
      }
      case "tool_use": {
        const tool = str(e.tool);
        const step: StepItem = {
          step: describeTool(tool, e.input, root),
          status: "pending",
          id: typeof e.id === "string" ? e.id : null,
          call: callKey(tool, e.input),
        };
        group(at).push(step);
        runSteps.push(step);
        break;
      }
      case "tool_result": {
        const step = runSteps.find((s) => s.id !== null && s.id === e.id);
        if (step && step.status !== "blocked")
          step.status = e.is_error === true ? "failed" : "done";
        break;
      }
      case "denied": {
        // Reported when a run ends, without the call's id: match tool and input.
        const call = callKey(str(e.tool), e.input);
        const step = runSteps.find((s) => s.call === call && s.status !== "blocked");
        if (step) step.status = "blocked";
        else {
          const added: StepItem = {
            step: describeTool(str(e.tool), e.input, root),
            status: "blocked",
            id: null,
            call,
          };
          group(at).push(added);
          runSteps.push(added);
        }
        break;
      }
      case "stderr":
        group(at).push({
          step: { kind: "other", icon: "alert", verb: "Warning", target: clip(str(e.text), 300) },
          status: "done",
          id: null,
          call: "",
          quiet: true,
        });
        break;
      case "test_started": {
        const command = Array.isArray(e.command) ? formatCommand(e.command.map(String)) : "";
        items.push({ kind: "tests", status: "running", text: "Running tests", command, at });
        break;
      }
      case "test_finished": {
        const text =
          e.aborted === true
            ? "Tests stopped"
            : testOutcomeText(
                str(e.outcome),
                typeof e.exit_code === "number" ? e.exit_code : null,
                str(e.error),
              );
        const status =
          e.aborted === true ? "stopped" : e.outcome === "passed" ? "passed" : "failed";
        const last = items.at(-1);
        if (last?.kind === "tests" && last.status === "running") {
          last.status = status;
          last.text = text;
        } else items.push({ kind: "tests", status, text, command: "", at });
        break;
      }
      case "runner_error":
        items.push({ kind: "notice", text: clip(str(e.message), MAX_NOTICE), at });
        break;
      case "malformed":
        items.push({
          kind: "notice",
          text: clip(`The agent printed something unreadable: ${str(e.line)}`, MAX_NOTICE),
          at,
        });
        break;
      default:
        // Raw output and kinds this UI does not know stay in the event log only.
        break;
    }
  }
  return items;
}

const STATUS_TEXT: Record<StepStatus, string> = {
  pending: "",
  done: "",
  failed: "Failed",
  blocked: "Blocked",
};

function StepsView(props: { steps: readonly StepItem[]; live: boolean }): ReactNode {
  const { steps } = props;
  const blocked = steps.filter((s) => s.status === "blocked").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const counted = steps.filter((s) => !s.quiet).map((s) => ({ kind: s.step.kind as StepKind }));
  const warnings = steps.length - counted.length;
  const summary = [
    counted.length > 0 ? stepsSummary(counted) : "",
    warnings > 0 ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <details className="dk-steps" data-role="steps">
      <summary>
        <Icon name="chevronRight" />
        <span className="dk-steps-text">{summary}</span>
        {blocked > 0 ? (
          <span className="dk-flag" data-tone="warn">{`${blocked} blocked`}</span>
        ) : null}
        {failed > 0 ? (
          <span className="dk-flag" data-tone="danger">{`${failed} failed`}</span>
        ) : null}
        {props.live ? <Spinner /> : null}
      </summary>
      <ol className="dk-step-list">
        {steps.map((s, i) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: steps never reorder
            key={i}
            className="dk-step"
            data-status={s.status}
            data-kind={s.step.kind}
            {...(s.quiet ? { "data-tone": "muted" } : {})}
          >
            <Icon name={s.status === "blocked" ? "ban" : s.step.icon} />
            <span>{s.step.verb}</span>
            <span className="dk-step-target" title={s.step.target}>
              {s.step.target}
            </span>
            <span className="dk-step-status">
              {s.status === "failed" ? <Icon name="xCircle" /> : null}
              {STATUS_TEXT[s.status]}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

const TEST_TONE: Record<string, string> = {
  running: "neutral",
  passed: "ok",
  failed: "danger",
  stopped: "neutral",
};

/** Long instructions fold to a preview so the conversation stays in view. */
function InstructionsBubble(props: { text: string }): ReactNode {
  const long = props.text.length > 700 || props.text.split("\n").length > 14;
  const [open, setOpen] = useState(false);
  return (
    <div className="dk-bubble" data-clamped={long && !open ? "true" : undefined}>
      <Markdown text={props.text} />
      {long ? (
        <button type="button" className="dk-link dk-show-all" onClick={() => setOpen((o) => !o)}>
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
    </div>
  );
}

function Time(props: { at: string | null }): ReactNode {
  return props.at ? <time dateTime={props.at}>{formatClock(props.at)}</time> : null;
}

/** The transcript alone: turns, steps, and where each run began and ended. */
export function JobTranscript(props: {
  job: JobView;
  log: readonly JobLogEntryView[];
  logTotal: number;
}): ReactNode {
  const { job } = props;
  const complete = props.logTotal <= props.log.length;
  const items = transcriptItems(job, props.log, complete, job.sandbox?.path);
  const active = isActive(job.state);
  return (
    <>
      {complete ? null : (
        <p className="dk-muted dk-small">{`Earlier entries are left out. Showing the last ${props.log.length} of ${props.logTotal}.`}</p>
      )}
      <ol className="dk-transcript" aria-label="Transcript">
        {items.map((item, i) => {
          const key = `${i}`;
          const prev = items[i - 1];
          switch (item.kind) {
            case "owner":
              return (
                <li
                  key={key}
                  className="dk-turn-owner"
                  data-role="owner"
                  data-waiting={item.waiting ? "true" : undefined}
                >
                  <p className="dk-turn-label">
                    {item.waiting ? <Icon name="clock" /> : null}
                    <span>{item.label}</span>
                    <Time at={item.at} />
                  </p>
                  {item.label === "Instructions" ? (
                    <InstructionsBubble text={item.text} />
                  ) : (
                    <p className="dk-bubble dk-prewrap">{item.text}</p>
                  )}
                </li>
              );
            case "agent": {
              // One name line per stretch of agent output.
              const first = !(prev?.kind === "agent" || prev?.kind === "steps");
              return (
                <li key={key} className="dk-turn-agent" data-role="agent">
                  {first ? (
                    <p className="dk-turn-who">
                      <span className="dk-avatar" aria-hidden="true">
                        <Icon name="bolt" />
                      </span>
                      <span>Agent</span>
                      <Time at={item.at} />
                    </p>
                  ) : null}
                  <Markdown text={item.text} />
                </li>
              );
            }
            case "steps":
              return (
                <li key={key}>
                  <StepsView steps={item.steps} live={active && i === items.length - 1} />
                </li>
              );
            case "tests":
              return (
                <li key={key} className="dk-test-line" data-tone={TEST_TONE[item.status]}>
                  {item.status === "running" ? (
                    <Spinner />
                  ) : (
                    <Icon
                      name={
                        item.status === "passed"
                          ? "checkCircle"
                          : item.status === "failed"
                            ? "xCircle"
                            : "stop"
                      }
                    />
                  )}
                  <strong>{item.text}</strong>
                  {item.command ? <code>{item.command}</code> : null}
                </li>
              );
            case "run":
              return (
                <li key={key} className="dk-divider" data-role="run">
                  {[item.text, item.model, formatClock(item.at)].filter(Boolean).join(" · ")}
                </li>
              );
            case "end":
              return (
                <li
                  key={key}
                  className="dk-divider"
                  data-role="end"
                  data-tone={item.failed ? "danger" : undefined}
                >
                  {item.text}
                </li>
              );
            case "notice":
              return (
                <li key={key} className="dk-callout" data-tone="danger" data-role="notice">
                  <Icon name="alert" />
                  <span>{item.text}</span>
                </li>
              );
            default:
              return null;
          }
        })}
      </ol>
      {active ? (
        <p className="dk-working" role="status">
          <Spinner />
          {`${job.state === "running" ? "The agent is working" : job.state === "starting" ? "The agent is starting" : "Waiting to start"} · ${formatUsd(job.cost_total_usd)} so far`}
        </p>
      ) : (
        <p
          className="dk-visually-hidden"
          role="status"
        >{`${formatUsd(job.cost_total_usd)} spent`}</p>
      )}
    </>
  );
}

/** The Conversation tab: the transcript and a box to message the agent. */
export function JobConversation(props: {
  job: JobView;
  log: readonly JobLogEntryView[];
  logTotal: number;
  /** The job's word, such as "Job". */
  jobWord: string;
  busy: boolean;
  /** A message to the agent: sent now in review, or waiting for it while it works. */
  onMessage: (text: string) => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}): ReactNode {
  const { job } = props;
  const mode = replyMode(job.state);
  const [text, setText] = useState("");
  const send = () => {
    if (props.busy || text.trim().length === 0) return;
    props.onMessage(text.trim());
    setText("");
  };
  return (
    <section aria-label="Conversation" className="dk-conversation">
      <JobTranscript job={job} log={props.log} logTotal={props.logTotal} />
      {mode === "closed" ? (
        <p className="dk-closed">{`The agent is done. This ${props.jobWord.toLowerCase()} is ${job.state === "needs_input" ? "paused" : job.state}.`}</p>
      ) : (
        <div className="dk-job-composer">
          <form
            className="dk-composer"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <label htmlFor="job-feedback" className="dk-visually-hidden">
              Message the agent
            </label>
            <textarea
              id="job-feedback"
              ref={props.inputRef}
              className="dk-composer-input"
              rows={1}
              maxLength={20_000}
              placeholder={mode === "reply" ? "Ask for changes" : "Add a note for the agent"}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <div className="dk-composer-bar">
              <span className="dk-composer-hint">
                {mode === "reply"
                  ? "The agent continues in the same session."
                  : "The agent reads this when its current run ends."}
              </span>
              <button
                type="submit"
                className="dk-round"
                aria-label="Send"
                title="Send"
                disabled={props.busy || text.trim().length === 0}
              >
                <Icon name="send" />
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
