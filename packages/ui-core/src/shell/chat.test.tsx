import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ChatMessageView,
  type ChatProposalView,
  type ConversationView,
  DaemonClient,
  DaemonError,
} from "../api/client.ts";
import { createDefaultPanelRegistry } from "../index.ts";
import { App } from "./App.tsx";
import {
  bodyWithoutTitle,
  type ChatController,
  ChatPanel,
  type ChatState,
  ChatThread,
  chatErrorText,
  chatLabels,
  citationRenderer,
  hideProposalBlocks,
  ItemSourceView,
  NoteSourceView,
  ProposalCard,
  proposalEdits,
  sentSummary,
  starterQuestions,
} from "./chat.tsx";
import { Markdown } from "./markdown.tsx";

const at = "2026-01-01T00:00:00.000Z";
const noop = () => {};

const client = new DaemonClient({
  baseUrl: "",
  token: "t",
  fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch,
});

function expectNoInlineStyles(html: string): void {
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toContain("<script");
}

const proposal = (extra: Partial<ChatProposalView> = {}): ChatProposalView => ({
  id: "P1",
  kind: "work-item",
  title: "Send the budget",
  body: "Finish the numbers first.",
  status: "open",
  ...extra,
});

const answer = (extra: Partial<ChatMessageView> = {}): ChatMessageView => ({
  id: "m2",
  role: "assistant",
  content: "The budget is due **Friday** [S1]. Ask Sam [S1, S2]. Not a ref [S9].",
  at,
  status: "complete",
  sent: {
    to: "Fake model",
    model: "haiku",
    history: 0,
    sources: [
      { ref: "S1", kind: "note", id: "plans/budget.md", title: "Budget plan" },
      { ref: "S2", kind: "job", id: "j1", title: "Tidy the notes" },
    ],
    redacted: 1,
  },
  citations: [
    { ref: "S1", kind: "note", id: "plans/budget.md", title: "Budget plan" },
    { ref: "S2", kind: "job", id: "j1", title: "Tidy the notes" },
  ],
  proposals: [proposal()],
  ...extra,
});

const conversation = (messages: ChatMessageView[]): ConversationView => ({
  id: "c1",
  title: "When is the budget due?",
  created_at: at,
  updated_at: at,
  messages,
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

const threadProps = {
  labels: chatLabels(null),
  onOpenSource: noop,
  onOpenResult: noop,
  jobState: () => null,
};

function thread(chat: ChatController): string {
  return renderToString(<ChatThread chat={chat} idPrefix="t" {...threadProps} />);
}

describe("chat helpers", () => {
  it("hides proposal blocks while an answer streams", () => {
    const text = [
      "Here is a plan.",
      "::: proposal work-item",
      "title: Send the budget",
      "---",
      "Finish first.",
      ":::",
      "Then rest.",
    ].join("\n");
    expect(hideProposalBlocks(text)).toBe("Here is a plan.\nThen rest.");
    // An unclosed block hides the rest; a half line that may open one waits.
    expect(hideProposalBlocks("Plan.\n::: proposal note\ntitle: X\nbody")).toBe("Plan.");
    expect(hideProposalBlocks("Plan.\n::: prop")).toBe("Plan.");
    expect(hideProposalBlocks("Plan.\nNext")).toBe("Plan.\nNext");
    expect(hideProposalBlocks("")).toBe("");
  });

  it("turns known citations into buttons and keeps unknown refs as text", () => {
    const m = answer();
    const render = (text: string) =>
      renderToString(
        <Markdown text={text} renderCitation={citationRenderer(m.sent?.sources ?? [], noop)} />,
      );
    const html = render(m.content);
    expect(html).toContain('aria-label="Source S1: Budget plan"');
    expect(html).toContain('aria-label="Source S2: Tidy the notes"');
    expect(html.match(/class="dk-cite"/g)).toHaveLength(3);
    expect(html).toContain("Not a ref [S9].");
    expect(html).toContain("<strong>Friday</strong>");
    // A group with one unknown ref stays text as a whole.
    const mixed = render("x [S1, S7] y");
    expect(mixed).toContain("x [S1, S7] y");
    expect(mixed).not.toContain("dk-cite");
  });

  it("says what was sent in one line", () => {
    expect(
      sentSummary({ to: "Claude Code", model: "haiku", history: 1, sources: [], redacted: 0 }),
    ).toBe("Sent to Claude Code (haiku), no workspace data, 1 earlier message.");
    expect(
      sentSummary({
        to: "Claude Code",
        model: "haiku",
        history: 4,
        sources: [
          { kind: "note", id: "a" },
          { kind: "note", id: "b" },
        ],
        redacted: 2,
      }),
    ).toBe("Sent to Claude Code (haiku), 2 sources, 4 earlier messages, 2 likely secrets removed.");
  });

  it("sends only the fields the owner changed", () => {
    const p = proposal({ due: "2026-12-23" });
    const same = { title: p.title, body: p.body, due: "2026-12-23", priority: "" };
    expect(proposalEdits(p, same)).toEqual({});
    expect(proposalEdits(p, { ...same, title: " New title ", due: "", priority: "high" })).toEqual({
      title: "New title",
      due: null,
      priority: "high",
    });
    // Replies have no title; notes and jobs have no due date or priority.
    const reply = proposal({ kind: "reply", title: "Reply to Sam" });
    expect(proposalEdits(reply, { ...same, title: "x", body: "Thanks" })).toEqual({
      body: "Thanks",
    });
    const note = proposal({ kind: "note" });
    expect(proposalEdits(note, { ...same, due: "", priority: "urgent" })).toEqual({});
  });

  it("puts daemon error codes into words", () => {
    expect(chatErrorText(new DaemonError(409, "chat_busy"))).toMatch(/Still answering/);
    expect(chatErrorText(new DaemonError(404, "unknown_source"))).toBe(
      "That source no longer exists.",
    );
    expect(chatErrorText(new DaemonError(500, "boom"))).toBe("Request failed (boom).");
    expect(chatErrorText(new Error("x"))).toBe("Request failed.");
  });

  it("takes words from the workspace's packs", () => {
    expect(chatLabels(null)).toEqual({ job: "Job", jobs: "Jobs", workItem: "Work item" });
    const errands = chatLabels({
      job: { singular: "Errand", plural: "Errands" },
      work_item: { singular: "Chore", plural: "Chores" },
    });
    expect(errands).toEqual({ job: "Errand", jobs: "Errands", workItem: "Chore" });
    expect(starterQuestions(errands)).toContain("Summarize my recent errands");
  });
});

describe("chat rendering", () => {
  it("shows answers as Markdown with citation buttons, sources, proposals, and what was sent", () => {
    const chat = controller({
      openId: "c1",
      conversation: conversation([
        {
          id: "m1",
          role: "user",
          content: "When is the <b>budget</b> due?",
          at,
          status: "complete",
        },
        answer(),
      ]),
    });
    const html = thread(chat);
    expectNoInlineStyles(html);
    // Text is escaped, never rendered as markup.
    expect(html).toContain("When is the &lt;b&gt;budget&lt;/b&gt; due?");
    expect(html).toContain("<strong>Friday</strong>");
    expect(html).toContain('aria-label="Source S1: Budget plan"');
    expect(html).toContain('aria-label="Source S2: Tidy the notes"');
    expect(html).toContain("Not a ref [S9].");
    expect(html).toContain('aria-label="Sources"');
    expect(html).toContain('<span class="dk-source-title">Budget plan</span>');
    expect(html).toContain('aria-label="Suggestion: Work item: Send the budget"');
    expect(html).toContain(">Create work item<");
    expect(html).toContain(">Edit<");
    expect(html).toContain(">Dismiss<");
    expect(html).toContain("What was sent");
    expect(html).toContain("2 sources, 0 earlier messages, 1 likely secret removed.");
    expect(html).toContain("S2 job: Tidy the notes");
    // Not empty, so no welcome and no starters.
    expect(html).not.toContain("Ask about your work");
    expect(html).not.toContain("dk-starter");
  });

  it("welcomes an empty conversation with questions to start from", () => {
    const html = thread(controller());
    expect(html).toContain('data-empty="true"');
    expect(html).toContain("Ask about your work");
    expect(html).toContain(">What needs my attention?<");
    expect(html).toContain(">Summarize my recent jobs<");
    expect(html).toContain('aria-label="Send"');
    // The Agent switch starts off, and the box asks a question.
    expect(html).toMatch(/<input type="checkbox"(?![^>]*checked)/);
    expect(html).toContain(">Agent<");
    expect(html).toContain("Ask about this workspace");
  });

  it("streams an answer without its proposal blocks and offers Stop", () => {
    const chat = controller({
      openId: "c1",
      answering: true,
      streaming: "Working on it.\n::: proposal note\ntitle: Secret plan\n",
      conversation: conversation([
        { id: "m1", role: "user", content: "Plan my day", at, status: "complete" },
      ]),
    });
    const html = thread(chat);
    expect(html).toContain('data-status="streaming"');
    expect(html).toContain("Working on it.");
    expect(html).not.toContain("Secret plan");
    expect(html).toContain('aria-label="Stop"');
    expect(html).toContain(">Answering<");
  });

  it("shows that it is thinking before the first words arrive", () => {
    const chat = controller({
      openId: "c1",
      answering: true,
      streaming: "",
      conversation: conversation([
        { id: "m1", role: "user", content: "Plan my day", at, status: "complete" },
      ]),
    });
    expect(thread(chat)).toContain("Thinking");
  });

  it("marks a request made with Agent on", () => {
    const chat = controller({
      openId: "c1",
      conversation: conversation([
        { id: "m1", role: "user", content: "Tidy it", at, status: "complete", as_job: true },
      ]),
    });
    expect(thread(chat)).toContain("Job request");
  });

  it("shows failed and stopped answers", () => {
    const chat = controller({
      openId: "c1",
      conversation: conversation([
        { id: "m1", role: "user", content: "a", at, status: "complete" },
        answer({ id: "m2", content: "", status: "error", error: "timed out", proposals: [] }),
        { id: "m3", role: "user", content: "b", at, status: "complete" },
        answer({ id: "m4", content: "Half", status: "cancelled", proposals: [] }),
      ]),
    });
    const html = thread(chat);
    expect(html).toContain("The answer failed: timed out");
    expect(html).toContain("Stopped.");
  });

  it("explains that Ask is off and disables the question box", () => {
    const chat = controller({
      status: {
        enabled: false,
        reason: "AI is off for this workspace. Turn it on in its config.",
        to: "Fake model",
        model: null,
      },
    });
    const html = thread(chat);
    expect(html).toContain("AI is off for this workspace. Turn it on in its config.");
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
  });

  it("shows each proposal kind and decided proposals", () => {
    const labels = chatLabels({
      job: { singular: "Errand", plural: "Errands" },
      work_item: { singular: "Chore", plural: "Chores" },
    });
    const render = (p: ChatProposalView, jobState?: (id: string) => string | null) =>
      renderToString(
        <ProposalCard
          proposal={p}
          labels={labels}
          busy={false}
          onAccept={noop}
          onDismiss={noop}
          onOpenResult={noop}
          {...(jobState ? { jobState } : {})}
        />,
      );
    expect(render(proposal({ kind: "note" }))).toContain("Save note");
    expect(render(proposal())).toContain("Create chore");
    const job = render(proposal({ kind: "job", body: "Count the **beans**." }));
    expect(job).toContain("Start errand");
    // Bodies are Markdown, and a job says nothing lands without approval.
    expect(job).toContain("<strong>beans</strong>");
    expect(job).toContain("Nothing lands in your project until you approve it.");
    const reply = render(
      proposal({
        kind: "reply",
        title: "Reply",
        target: { ref: "S1", kind: "message", id: "m", title: "Sam's question" },
      }),
    );
    expect(reply).toContain("Reply draft: Sam&#x27;s question");
    expect(reply).toContain("Draft reply");
    const accepted = render(
      proposal({ kind: "reply", status: "accepted", result: { ref: "p1", view: "approvals" } }),
    );
    expect(accepted).toContain("Draft is waiting in Approvals");
    expect(accepted).toContain(">Open<");
    expect(accepted).not.toContain(">Dismiss<");
    // A started job shows where it stands now.
    const started = render(
      proposal({ kind: "job", status: "accepted", result: { ref: "j1", view: "job" } }),
      (id) => (id === "j1" ? "running" : null),
    );
    expect(started).toContain(">Running<");
    expect(started).toContain("Open errand");
    expect(render(proposal({ status: "dismissed" }))).toContain("Dismissed.");
    expect(render(proposal({ due: "2026-12-23", priority: "high" }))).toContain(
      "Due 2026-12-23, Priority high",
    );
  });

  it("renders the panel with its conversation picker and a close button", () => {
    const chat = controller({
      conversations: [{ id: "c1", title: "Earlier", created_at: at, updated_at: at, messages: 2 }],
    });
    const html = renderToString(
      <ChatPanel chat={chat} {...threadProps} onClose={noop} onOpenView={noop} />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain('aria-label="Ask panel"');
    expect(html).toContain(">New chat<");
    expect(html).toContain(">Earlier<");
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('title="Close (Esc)"');
    expect(html).toContain('aria-label="Open on Home"');
    expect(html).toContain('id="chat-panel-question"');
  });

  it("drops a first heading that repeats the note's title", () => {
    expect(bodyWithoutTitle("# Budget plan\n\nDue Friday.", "Budget plan")).toBe("Due Friday.");
    expect(bodyWithoutTitle("## budget PLAN ##\nDue", "Budget plan")).toBe("Due");
    expect(bodyWithoutTitle("# Other\nDue", "Budget plan")).toBe("# Other\nDue");
    expect(bodyWithoutTitle("Due Friday.", "Budget plan")).toBe("Due Friday.");
  });

  it("renders a note source read only", () => {
    const html = renderToString(
      <NoteSourceView
        note={{
          path: "plans/budget.md",
          title: "Budget plan",
          type: "work-item",
          fields: { title: "Budget plan", status: "open", tags: ["money"] },
          body: "Numbers <here> and **more**",
          truncated: true,
        }}
        error={null}
        onBack={noop}
      />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain("Budget plan");
    expect(html).toContain("plans/budget.md");
    expect(html).toContain("<dt>status</dt><dd>open</dd>");
    expect(html).toContain("<dd>[&quot;money&quot;]</dd>");
    expect(html).toContain("Numbers &lt;here&gt; and <strong>more</strong>");
    expect(html).toContain("Cut short");
    expect(html).not.toContain("<textarea");
    const gone = renderToString(
      <NoteSourceView note={null} error="That source no longer exists." onBack={noop} />,
    );
    expect(gone).toContain("That source no longer exists.");
  });

  it("renders a connector's item as plain text, with a link only to https", () => {
    const item = {
      id: "talk/message:1",
      kind: "message",
      connector: "talk",
      provider: "slack",
      title: "Kim in #plans: numbers?",
      text: "From: Kim\n\nSend <b>numbers</b> **now**",
      link: "https://chat.example.com/1",
    };
    const html = renderToString(<ItemSourceView item={item} onBack={noop} />);
    expectNoInlineStyles(html);
    expect(html).toContain("Kim in #plans: numbers?");
    expect(html).toContain("Message from talk (slack)");
    // Not markup: tags and emphasis show as written.
    expect(html).toContain("Send &lt;b&gt;numbers&lt;/b&gt; **now**");
    expect(html).toContain('href="https://chat.example.com/1"');
    expect(html).toContain('rel="noopener noreferrer"');
    for (const link of ["javascript:alert(1)", "http://chat.example.com/1", "not a url"]) {
      const other = renderToString(<ItemSourceView item={{ ...item, link }} onBack={noop} />);
      expect(other).not.toContain("<a ");
    }
  });

  it("opens the panel over another view, with Ask and the chats in the sidebar", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces: [{ id: "a", name: "Workbench", type: "personal" }],
          current: "a",
          view: "approvals",
          chatPanelOpen: true,
          chat: {
            status: { enabled: true, reason: null, to: "Fake model", model: null },
            conversations: [
              { id: "c1", title: "Earlier", created_at: at, updated_at: at, messages: 2 },
            ],
          },
        }}
      />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain('aria-label="Ask panel"');
    expect(html).toContain('<kbd class="dk-kbd">Ctrl J</kbd>');
    expect(html).toContain('aria-labelledby="side-chats-title"');
    expect(html).toContain('aria-label="Delete Earlier"');
    // The view underneath is still there.
    expect(html).toContain('class="dk-main"');
    expect(html).toContain('aria-labelledby="approvals-title"');
  });

  it("puts the conversation on Home, with no separate chat view", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces: [{ id: "a", name: "Workbench", type: "personal" }],
          current: "a",
          view: "home",
        }}
      />,
    );
    expect(html).toContain('aria-label="Home"');
    expect(html).toContain('id="home-question"');
    expect(html).toContain('data-layout="fill"');
    expect(html).not.toContain('aria-label="Ask panel"');
    expect(html).not.toContain(">Chat<");
  });
});
