import type { ReactNode, RefObject } from "react";
import type { ChatSourceRefView, JobView, PanelView } from "../api/client.ts";
import type { PanelRegistry } from "../panels/registry.ts";
import { type ChatController, type ChatLabels, ChatThread } from "./chat.tsx";
import { formatUsd } from "./format.ts";
import { isActive, needsOwner } from "./job-state.ts";
import type { JobLabels } from "./jobs.tsx";
import { JobState } from "./ui.tsx";
import { PanelGrid } from "./views.tsx";

/**
 * Home: the owner's main place to work. The conversation takes the page; the
 * owner's jobs and the packs' panels sit in a rail beside it. Talking to a
 * job's agent happens in that job, never here: this conversation does not
 * reach a job once it is started.
 */

/** Jobs worth a glance first: waiting on the owner, then working, then the latest finished. */
export function homeJobs(jobs: readonly JobView[], finishedShown = 5): JobView[] {
  const waiting = jobs.filter((j) => needsOwner(j.state));
  const working = jobs.filter((j) => isActive(j.state));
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
  jobState: (jobId: string) => string | null;
  onOpenJob: (id: string) => void;
  onOpenJobs: () => void;
  onOpenSource: (source: ChatSourceRefView) => void;
  onOpenResult: (result: { ref: string; view: string }) => void;
}): ReactNode {
  const s = props.chat.state;
  const shown = homeJobs(props.jobs);
  const plural = props.jobLabels.job.plural;
  const title =
    s.openId === null
      ? null
      : (s.conversation?.title ?? s.conversations.find((c) => c.id === s.openId)?.title ?? "Chat");
  return (
    <section className="dk-home" aria-label="Home">
      <div className="dk-home-chat">
        {title !== null ? (
          <header className="dk-chat-head">
            <h1 className="dk-chat-title">{title}</h1>
          </header>
        ) : (
          <h1 className="dk-visually-hidden">New chat</h1>
        )}
        <ChatThread
          chat={props.chat}
          labels={props.labels}
          idPrefix="home"
          onOpenSource={props.onOpenSource}
          onOpenResult={props.onOpenResult}
          jobState={props.jobState}
          {...(props.composerRef ? { composerRef: props.composerRef } : {})}
        />
      </div>
      <aside className="dk-home-rail" aria-labelledby="home-jobs-title">
        <section className="dk-section" aria-labelledby="home-jobs-title">
          <div className="dk-section-head">
            <h2 id="home-jobs-title" className="dk-section-title">
              {plural}
            </h2>
            {props.jobs.length > 0 ? (
              <button type="button" className="dk-link" onClick={props.onOpenJobs}>
                View all
              </button>
            ) : null}
          </div>
          {shown.length === 0 ? (
            <p className="dk-rail-empty">
              None yet. Turn on Agent in the message box to hand a task to an agent.
            </p>
          ) : (
            <ul className="dk-rail-jobs">
              {shown.map((j) => (
                <li key={j.id} data-state={j.state}>
                  <button
                    type="button"
                    className="dk-rail-job"
                    onClick={() => props.onOpenJob(j.id)}
                  >
                    <span className="dk-rail-job-title">{j.title}</span>
                    <span className="dk-rail-job-meta">
                      <JobState state={j.state} />
                      {j.cost_total_usd > 0 ? <span>{formatUsd(j.cost_total_usd)}</span> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
        <PanelGrid
          panels={props.panels}
          workspaceId={props.workspaceId}
          registry={props.registry}
        />
      </aside>
    </section>
  );
}
