import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatProposalView, JobView } from "../api/client.ts";
import { createDefaultPanelRegistry } from "../index.ts";
import { type ChatController, type ChatState, chatLabels, ProposalCard } from "./chat.tsx";
import { HomeView, homeJobs } from "./home.tsx";
import { jobLabels } from "./jobs.tsx";

const at = "2026-01-01T00:00:00.000Z";
const noop = () => {};

const job = (id: string, state: string, cost = 0): JobView => ({
  id,
  title: `Job ${id}`,
  instructions: "Do it",
  state,
  source: "chat",
  created_at: at,
  updated_at: at,
  budget: {},
  cost_total_usd: cost,
  tokens_total: 0,
});

function controller(state: Partial<ChatState> = {}): ChatController {
  return {
    state: {
      status: { enabled: true, reason: null, to: "Fake model", model: null },
      conversations: [],
      openId: null,
      conversation: null,
      answering: false,
      streaming: null,
      sending: false,
      deciding: null,
      error: null,
      ...state,
    },
    select: noop,
    ask: async () => true,
    cancel: noop,
    remove: async () => {},
    accept: async () => null,
    dismiss: async () => {},
    clearError: noop,
  };
}

const vocab = { job: { singular: "Errand", plural: "Errands" } };

function home(jobs: JobView[]): string {
  return renderToString(
    <HomeView
      chat={controller()}
      labels={chatLabels(vocab)}
      jobLabels={jobLabels(vocab)}
      jobs={jobs}
      panels={[]}
      workspaceId="a"
      registry={createDefaultPanelRegistry()}
      jobStatus={() => null}
      onOpenJob={noop}
      onOpenSource={noop}
      onOpenResult={noop}
    />,
  );
}

describe("Home", () => {
  it("lists jobs waiting on the owner first, then working, then a few finished", () => {
    const jobs = [
      job("a", "approved"),
      job("b", "running"),
      job("c", "review"),
      ...["d", "e", "f", "g", "h", "i"].map((id) => job(id, "rejected")),
      job("j", "needs_input"),
    ];
    expect(homeJobs(jobs).map((j) => j.id)).toEqual(["c", "j", "b", "a", "d", "e", "f", "g"]);
  });

  it("is the assistant with a Make this a job box, and the owner's jobs beside it", () => {
    const html = home([job("a", "review", 0.25), job("b", "running")]);
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).toContain('aria-label="Home"');
    expect(html).toContain("<h2>Assistant</h2>");
    expect(html).toMatch(/type="checkbox"[^>]*\/?>Make this a errand/);
    expect(html).toContain("Your errands");
    expect(html).toContain("Job a");
    expect(html).toContain("Ready for review");
    expect(html).toContain("$0.25");
    // Nothing to fill in: no job form on Home.
    expect(html).not.toContain("Instructions for the agent");
    expect(home([])).toContain("None yet. Check &quot;Make this a errand&quot;");
  });

  it("a job card starts in one click, then only shows status and a way to the job", () => {
    const p: ChatProposalView = {
      id: "P1",
      kind: "job",
      title: "Count the harvest",
      body: "Write the counts to harvest.md",
      status: "open",
    };
    const card = (q: ChatProposalView, status: string | null = null) =>
      renderToString(
        <ProposalCard
          proposal={q}
          labels={chatLabels(vocab)}
          busy={false}
          onAccept={noop}
          onDismiss={noop}
          onOpenResult={noop}
          jobStatus={() => status}
        />,
      );
    const open = card(p);
    expect(open).toContain("Start errand");
    expect(open).toContain("Write the counts to harvest.md");
    const started = card(
      { ...p, status: "accepted", result: { ref: "j1", view: "job" } },
      "Running.",
    );
    expect(started).toContain("Running.");
    expect(started).toContain("Open errand");
    expect(started).not.toContain("Start errand");
    expect(started).not.toContain("<textarea");
  });
});
