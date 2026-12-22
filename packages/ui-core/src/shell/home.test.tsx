import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatProposalView, JobView, PanelView } from "../api/client.ts";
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

const panel: PanelView = {
  id: "p1",
  pack_id: "garden",
  feature_id: "beds",
  value: { title: "Garden beds", component: "core.text", description: "North bed", size: "medium" },
};

function home(
  jobs: JobView[],
  extra: { panels?: PanelView[]; chat?: ChatController } = {},
): string {
  return renderToString(
    <HomeView
      chat={extra.chat ?? controller()}
      labels={chatLabels(vocab)}
      jobLabels={jobLabels(vocab)}
      jobs={jobs}
      panels={extra.panels ?? []}
      workspaceId="a"
      registry={createDefaultPanelRegistry()}
      jobState={() => null}
      onOpenJob={noop}
      onOpenJobs={noop}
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
      job("k", "interrupted"),
    ];
    expect(homeJobs(jobs).map((j) => j.id)).toEqual(["c", "j", "k", "b", "a", "d", "e", "f", "g"]);
  });

  it("is the conversation with an Agent switch, and the owner's jobs and panels beside it", () => {
    const html = home([job("a", "review", 0.25), job("b", "running")], { panels: [panel] });
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).toContain('aria-label="Home"');
    expect(html).toMatch(
      /<input type="checkbox"[^>]*\/?>(<svg[\s\S]*?<\/svg>)?<span>Agent<\/span>/,
    );
    expect(html).toContain('aria-labelledby="home-jobs-title"');
    expect(html).toContain(">Errands</h2>");
    expect(html).toContain(">View all<");
    expect(html).toContain("Job a");
    expect(html).toContain("Ready for review");
    expect(html).toContain("$0.25");
    expect(html).toContain('aria-label="Garden beds"');
    expect(html).toContain("North bed");
    // Nothing to fill in: no job form on Home.
    expect(html).not.toContain("Instructions for the agent");
    const empty = home([]);
    expect(empty).toContain("None yet. Turn on Agent in the message box");
    expect(empty).not.toContain(">View all<");
  });

  it("titles an open conversation", () => {
    const chat = controller({
      openId: "c1",
      conversations: [
        { id: "c1", title: "Plan the week", created_at: at, updated_at: at, messages: 2 },
      ],
    });
    expect(home([], { chat })).toContain('<h1 class="dk-chat-title">Plan the week</h1>');
  });

  it("a job card starts in one click, then only shows status and a way to the job", () => {
    const p: ChatProposalView = {
      id: "P1",
      kind: "job",
      title: "Count the harvest",
      body: "Write the counts to harvest.md",
      status: "open",
    };
    const card = (q: ChatProposalView, state: string | null = null) =>
      renderToString(
        <ProposalCard
          proposal={q}
          labels={chatLabels(vocab)}
          busy={false}
          onAccept={noop}
          onDismiss={noop}
          onOpenResult={noop}
          jobState={() => state}
        />,
      );
    const open = card(p);
    expect(open).toContain("Start errand");
    expect(open).toContain("Write the counts to harvest.md");
    const started = card(
      { ...p, status: "accepted", result: { ref: "j1", view: "job" } },
      "running",
    );
    expect(started).toContain(">Running<");
    expect(started).toContain("Open errand");
    expect(started).not.toContain("Start errand");
    expect(started).not.toContain("<textarea");
    // Before the job list catches up, it says the job started.
    const fresh = card({ ...p, status: "accepted", result: { ref: "j1", view: "job" } });
    expect(fresh).toContain("Errand started.");
  });
});
