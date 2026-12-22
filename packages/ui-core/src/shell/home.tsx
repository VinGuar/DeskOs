import type { ReactNode, RefObject } from "react";
import type { ChatSourceRefView, JobView, PanelView } from "../api/client.ts";
import type { PanelRegistry } from "../panels/registry.ts";
import { type ChatController, type ChatLabels, ChatThread } from "./chat.tsx";
import { formatUsd, type JobLabels, stateLabel } from "./jobs.tsx";
import { PanelGrid } from "./views.tsx";

/**
 * Home: the owner's main place to work. The assistant takes the page; the
 * jobs it started (and any others) sit beside it, and pack panels below.
 * Talking to a job's agent happens in that job, never here: this
 * conversation does not reach a job once it is started.
 */

/** Jobs worth a glance first: waiting on the owner, then working, then the latest finished. */
export function homeJobs(jobs: readonly JobView[], finishedShown = 5): JobView[] {
  const waiting = jobs.filter((j) => j.state === "review" || j.state === "needs_input");
  const working = jobs.filter((j) => ["queued", "starting", "running"].includes(j.state));
  const rest = jobs
    .filter((j) => !waiting.includes(j) && !working.includes(j))
    .slice(0, finishedShown);
  return [...waiting, ...working, ...rest];
}

export function HomeView(props: {
  chat: ChatController;
  labels: ChatLabels;
  jobLabels: JobLabels;
  jobs: readonly JobView[];
  panels: readonly PanelView[];
  workspaceId: string;
  registry: PanelRegistry;
  composerRef?: RefObject<HTMLTextAreaElement | null>;
  jobStatus: (jobId: string) => string | null;
  onOpenJob: (id: string) => void;
  onOpenSource: (source: ChatSourceRefView) => void;
  onOpenResult: (result: { ref: string; view: string }) => void;
}): ReactNode {
  const s = props.chat.state;
  const shown = homeJobs(props.jobs);
  const plural = props.jobLabels.job.plural;
  return (
    <section className="dk-home" aria-label="Home">
      <div className="dk-home-main">
        <header className="dk-home-head">
          <h2>Assistant</h2>
          <label className="dk-visually-hidden" htmlFor="home-pick">
            Conversation
          </label>
          <select
            id="home-pick"
            className="dk-input"
            value={s.openId ?? ""}
            onChange={(e) => props.chat.select(e.target.value === "" ? null : e.target.value)}
          >
            <option value="">New conversation</option>
            {s.conversations.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <button type="button" className="dk-button" onClick={() => props.chat.select(null)}>
            New conversation
          </button>
        </header>
        <ChatThread
          chat={props.chat}
          labels={props.labels}
          idPrefix="home"
          onOpenSource={props.onOpenSource}
          onOpenResult={props.onOpenResult}
          jobStatus={props.jobStatus}
          {...(props.composerRef ? { composerRef: props.composerRef } : {})}
        />
      </div>
      <aside className="dk-home-side" aria-label={`Your ${plural.toLowerCase()}`}>
        <h2>{`Your ${plural.toLowerCase()}`}</h2>
        {shown.length === 0 ? (
          <p className="dk-muted">
            {`None yet. Check "Make this a ${props.labels.job.toLowerCase()}" in the assistant to hand work to an agent.`}
          </p>
        ) : (
          <ul className="dk-list dk-home-jobs">
            {shown.map((j) => (
              <li key={j.id} data-state={j.state}>
                <button type="button" className="dk-link" onClick={() => props.onOpenJob(j.id)}>
                  {j.title}
                </button>
                <span className={`dk-state dk-state-${j.state}`}>{stateLabel(j.state)}</span>
                {j.cost_total_usd > 0 ? (
                  <span className="dk-muted">{formatUsd(j.cost_total_usd)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </aside>
      {props.panels.length > 0 ? (
        <div className="dk-home-panels">
          <PanelGrid
            panels={[...props.panels]}
            workspaceId={props.workspaceId}
            registry={props.registry}
          />
        </div>
      ) : null}
    </section>
  );
}
