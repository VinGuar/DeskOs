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
  answerParts,
  type ChatController,
  ChatPanel,
  type ChatState,
  ChatView,
  chatErrorText,
  chatLabels,
  hideProposalBlocks,
  NoteSourceView,
  ProposalCard,
  proposalEdits,
  sentSummary,
} from "./chat.tsx";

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
  content: "The budget is due Friday [S1]. Ask Sam [S1, S2]. Not a ref [S9].",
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
  onPrefillJob: noop,
};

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

  it("splits citations out of the text, keeping unknown refs as text", () => {
    const m = answer();
    const parts = answerParts(m.content, m.sent?.sources ?? []);
    expect(parts.map((p) => (p.kind === "text" ? p.text : `<${p.ref}>`)).join("")).toBe(
      "The budget is due Friday <S1>. Ask Sam <S1><S2>. Not a ref [S9].",
    );
    const cite = parts.find((p) => p.kind === "cite");
    expect(cite).toMatchObject({ source: { kind: "note", id: "plans/budget.md" } });
    // A group with one unknown ref stays text as a whole.
    expect(answerParts("x [S1, S7] y", m.sent?.sources ?? [])).toEqual([
      { kind: "text", text: "x [S1, S7] y" },
    ]);
    expect(answerParts("", [])).toEqual([]);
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
    expect(chatLabels(null)).toEqual({ job: "Job", workItem: "Work item" });
    expect(
      chatLabels({
        job: { singular: "Errand", plural: "Errands" },
        work_item: { singular: "Chore", plural: "Chores" },
      }),
    ).toEqual({ job: "Errand", workItem: "Chore" });
  });
});

describe("chat rendering", () => {
  it("shows answers with citation buttons, sources, proposals, and what was sent", () => {
    const chat = controller({
      openId: "c1",
      conversations: [
        { id: "c1", title: "When is the budget due?", created_at: at, updated_at: at, messages: 2 },
      ],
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
    const html = renderToString(<ChatView chat={chat} {...threadProps} />);
    expectNoInlineStyles(html);
    expect(html).toContain('aria-label="Conversations"');
    expect(html).toContain('aria-current="true"');
    // Text is escaped, never rendered as markup.
    expect(html).toContain("When is the &lt;b&gt;budget&lt;/b&gt; due?");
    expect(html).toContain('aria-label="Source S1: Budget plan"');
    expect(html).toContain('aria-label="Source S2: Tidy the notes"');
    expect(html).toContain("Not a ref [S9].");
    expect(html).toContain('aria-label="Sources"');
    expect(html).toContain("S1 Budget plan");
    expect(html).toContain('aria-label="Suggestion: Work item: Send the budget"');
    expect(html).toContain("Create work item");
    expect(html).toContain(">Edit<");
    expect(html).toContain(">Dismiss<");
    expect(html).toContain("What was sent");
    expect(html).toContain("2 sources, 0 earlier messages, 1 likely secret removed.");
    expect(html).toContain("S2 job: Tidy the notes");
    expect(html).toContain('aria-label="Delete When is the budget due?"');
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
    const html = renderToString(<ChatView chat={chat} {...threadProps} />);
    expect(html).toContain('data-status="streaming"');
    expect(html).toContain("Working on it.");
    expect(html).not.toContain("Secret plan");
    expect(html).toContain(">Stop<");
    expect(html).toContain(">Answering<");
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
    const html = renderToString(<ChatView chat={chat} {...threadProps} />);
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
    const html = renderToString(<ChatView chat={chat} {...threadProps} />);
    expect(html).toContain("AI is off for this workspace. Turn it on in its config.");
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
    expect(html).toContain("No conversations yet.");
  });

  it("shows each proposal kind and decided proposals", () => {
    const labels = chatLabels({
      job: { singular: "Errand", plural: "Errands" },
      work_item: { singular: "Chore", plural: "Chores" },
    });
    const render = (p: ChatProposalView) =>
      renderToString(
        <ProposalCard
          proposal={p}
          labels={labels}
          busy={false}
          onAccept={noop}
          onDismiss={noop}
          onOpenResult={noop}
        />,
      );
    expect(render(proposal({ kind: "note" }))).toContain("Save note");
    expect(render(proposal())).toContain("Create chore");
    expect(render(proposal({ kind: "job" }))).toContain("Open errand form");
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
    expect(render(proposal({ status: "dismissed" }))).toContain("Dismissed.");
    expect(render(proposal({ due: "2026-12-23", priority: "high" }))).toContain(
      "Due 2026-12-23, Priority high",
    );
  });

  it("renders the panel with its conversation picker and close hint", () => {
    const chat = controller({
      conversations: [{ id: "c1", title: "Earlier", created_at: at, updated_at: at, messages: 2 }],
    });
    const html = renderToString(
      <ChatPanel chat={chat} {...threadProps} onClose={noop} onOpenView={noop} />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain('aria-label="Ask panel"');
    expect(html).toContain("New conversation");
    expect(html).toContain(">Earlier<");
    expect(html).toContain("<kbd>Esc</kbd>");
    expect(html).toContain('id="chat-panel-question"');
  });

  it("renders a note source read only", () => {
    const html = renderToString(
      <NoteSourceView
        note={{
          path: "plans/budget.md",
          title: "Budget plan",
          type: "work-item",
          fields: { title: "Budget plan", status: "open", tags: ["money"] },
          body: "Numbers <here>",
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
    expect(html).toContain("Numbers &lt;here&gt;");
    expect(html).toContain("Cut short");
    expect(html).not.toContain("<textarea");
    const gone = renderToString(
      <NoteSourceView note={null} error="That source no longer exists." onBack={noop} />,
    );
    expect(gone).toContain("That source no longer exists.");
  });

  it("puts Chat in the header, the Ask button, and the panel over another view", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces: [{ id: "a", name: "Workbench", type: "personal" }],
          current: "a",
          view: "dashboard",
          chatPanelOpen: true,
          chat: {
            status: { enabled: true, reason: null, to: "Fake model", model: null },
          },
        }}
      />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain(">Chat<");
    expect(html).toContain("Ask <kbd>Ctrl J</kbd>");
    expect(html).toContain('aria-label="Ask panel"');
    // The view underneath is still there.
    expect(html).toContain('class="dk-main"');
  });

  it("renders the Chat view in the app", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces: [{ id: "a", name: "Workbench", type: "personal" }],
          current: "a",
          view: "chat",
        }}
      />,
    );
    expect(html).toContain('aria-label="Chat"');
    expect(html).toContain('id="chat-view-question"');
    expect(html).not.toContain('aria-label="Ask panel"');
  });
});
