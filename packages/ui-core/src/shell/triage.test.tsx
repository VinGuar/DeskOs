import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaemonClient, DaemonError, type TriageItemView } from "../api/client.ts";
import { PanelRegistry } from "../panels/registry.ts";
import { App } from "./App.tsx";
import { formatDay } from "./format.ts";
import {
  canBeginReply,
  canMark,
  draftOf,
  gapsIn,
  keyAction,
  pressing,
  reasonText,
  replyFailureText,
  stepFrom,
  suggestionProblemText,
  type TriageState,
  TriageView,
  withDraft,
  withList,
} from "./triage.tsx";

const NOW = Date.parse("2026-03-10T12:00:00Z");

const item = (id: string, more: Partial<TriageItemView> = {}): TriageItemView => ({
  id: `talk/${id}`,
  thread: `talk/thread-${id}`,
  title: `Item ${id}`,
  priority: "needs_reply",
  reasons: [{ code: "question", points: 20 }],
  evidence: [{ id: `talk/${id}`, provider: "Chatter", title: `Item ${id}` }],
  ...more,
});

type OffAi = { enabled: false; reason: string | null; to: string };

const stateOf = (state: Partial<TriageState>): TriageState => ({
  items: null,
  total: 0,
  error: null,
  selected: null,
  place: 0,
  notice: null,
  drafts: {},
  replying: null,
  ...state,
});
const AI = { enabled: true, reason: null, to: "Claude" };
const view = (state: Partial<TriageState>, ai: typeof AI | OffAi | null = AI) =>
  renderToString(
    <TriageView
      state={stateOf(state)}
      actions={{
        select: () => {},
        mark: () => {},
        suggest: () => {},
        stopSuggesting: () => {},
        beginReply: () => {},
        writeReply: () => {},
        dropReply: () => {},
        submitReply: () => {},
      }}
      ai={ai}
      keys={true}
      onOpen={() => {}}
      onOpenApprovals={() => {}}
    />,
  );
const show = (...items: TriageItemView[]) => view({ items, total: items.length });

/** One group, from its heading to the end of its section. */
const group = (html: string, title: string): string | null =>
  html.split(`aria-label="${title}"`)[1]?.split("</section>")[0] ?? null;

describe("the list", () => {
  it("groups by priority and keeps the daemon's order inside a group", () => {
    const html = show(
      item("a", { priority: "blocking_someone" }),
      item("b"),
      item("c"),
      item("d", { priority: "noise" }),
      item("e", { priority: "brand_new" }),
    );
    expect(group(html, "Blocking someone")).toContain("Item a");
    const reply = group(html, "Needs a reply") ?? "";
    expect(reply.indexOf("Item b")).toBeGreaterThan(-1);
    expect(reply.indexOf("Item c")).toBeGreaterThan(reply.indexOf("Item b"));
    expect(reply).not.toContain("Item a");
    expect(group(html, "Noise")).toContain("Item d");
    // A priority this version does not know is not lost.
    expect(group(html, "Other")).toContain("Item e");
    expect(group(html, "Can wait")).toBeNull();
  });

  it("shows sender, ask, deadline with its words, and why, as plain text", () => {
    const html = show(
      item("a", {
        title: "<b>Pond</b>",
        sender: { name: "Kim" },
        ask: "Can **you** fix it by Friday?",
        deadline: "2026-03-13",
        due: "by Friday",
        reasons: [
          { code: "question", points: 20 },
          { code: "due_soon", points: 10 },
        ],
      }),
    );
    expect(html).toContain("&lt;b&gt;Pond&lt;/b&gt;");
    expect(html).toContain("Kim");
    expect(html).toContain("Can **you** fix it by Friday?");
    expect(html).toContain(`Due ${formatDay("2026-03-13", true)}`);
    expect(html).toContain("(&quot;by Friday&quot;)");
    expect(html).toContain("<li>Asks a question</li><li>Due within three days</li>");
  });

  it("tells what the joined message that decided asks, whose it is, and by when", () => {
    const html = show(
      item("a", {
        title: "Pond filter",
        deadline: "2026-04-30",
        reasons: [
          { code: "direct", points: 20, item: "mail/m1" },
          { code: "elsewhere", points: 5 },
        ],
        also: [
          { ...item("x"), title: "Unrelated talk", ask: "Another ask?" },
          {
            ...item("m"),
            id: "mail/m1",
            title: "Pump",
            sender: { name: "Sam" },
            ask: "Can you look today?",
            deadline: "2026-03-10",
          },
        ],
      }),
    );
    expect(html).toContain("Sam: Can you look today?");
    expect(html).not.toContain("Another ask?");
    expect(html).toContain(`Due ${formatDay("2026-03-10", true)}`);
    expect(html).not.toContain(formatDay("2026-04-30"));
    const [own, joined] = html.split('aria-label="Because of &quot;Pump&quot;"');
    expect(own).toContain("Came up in other places too");
    expect(joined).toContain("Sent to you directly");
  });

  it("links every source, one of each place in sight, and only safe addresses", () => {
    const evidence = ["1", "2", "3", "4", "5", "6"].map((n) => ({
      id: `talk/${n}`,
      provider: "Chatter",
      title: `Source ${n}`,
      link: n === "1" ? "https://example.com/1" : "javascript:alert(1)",
    }));
    const also = ["w", "x", "y"].map((id) => item(id));
    const html = show(item("a", { evidence, also }));
    const [seen = "", folded = ""] = html.split("<details");
    expect(seen).toContain("Source 4");
    expect(seen).not.toContain("Source 5");
    expect(folded).toContain("2 more sources");
    expect(folded).toContain("Open Source 6 from Chatter");
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('href="https://example.com/1"');
    expect(html).not.toContain("javascript:");
    expect(show(item("a"))).not.toContain("<details");
  });

  it("says when it loads, is empty, is cut short, or cannot be read", () => {
    expect(view({})).toContain("Loading");
    expect(view({ items: [], total: 0 })).toContain("Nothing waits on you");
    expect(view({ items: [item("a")], total: 9 })).toContain("Showing 1 of 9");
    const failed = view({ items: [item("a")], total: 1, error: "It broke." });
    expect(failed).toContain("It broke.");
    expect(failed).toContain("Item a");
    expect(view({ error: "It broke." })).not.toContain("Loading");
  });
});

describe("selecting and moving", () => {
  const [a, b, c] = [item("a", { priority: "blocking_someone" }), item("b"), item("c")];
  const list = (...items: TriageItemView[]) => ({ items, total: items.length });
  const step = (state: Partial<TriageState>, by: 1 | -1) => stepFrom(stateOf(state), by)?.title;

  it("steps in the order shown, from the first one, and stops at the ends", () => {
    // Shown last, whatever place the daemon gave it.
    const items = [item("x", { priority: "brand_new" }), a, b];
    expect(step({ items }, 1)).toBe("Item a");
    expect(step({ items }, -1)).toBe("Item a");
    expect(step({ items, selected: a.thread }, 1)).toBe("Item b");
    expect(step({ items, selected: b.thread }, 1)).toBe("Item x");
    expect(step({ items, selected: "talk/thread-x" }, 1)).toBe("Item x");
    expect(step({ items, selected: a.thread }, -1)).toBe("Item a");
    expect(step({ items: [] }, 1)).toBeUndefined();
    expect(step({}, 1)).toBeUndefined();
  });

  it("keeps an item selected when a new message changes its id, or it moves", () => {
    const before = stateOf({ ...list(a, b, c), selected: b.thread });
    const moved = { ...b, id: "talk/newer", priority: "noise" };
    const after = withList(before, list(a, c, moved));
    expect(after.selected).toBe(b.thread);
    expect(step(after, -1)).toBe("Item c");
  });

  it("selects nothing by itself when the item is gone, and goes on from its place", () => {
    const gone = withList(stateOf({ ...list(a, b, c), selected: b.thread }), list(a, c));
    expect(gone.selected).toBeNull();
    expect(step(gone, 1)).toBe("Item c");
    expect(step(gone, -1)).toBe("Item a");
    // Another reading of the list does not lose the place.
    expect(step(withList(gone, list(a, c)), 1)).toBe("Item c");
    const last = withList(stateOf({ ...list(a, b), selected: b.thread }), list(a));
    expect(step(last, 1)).toBe("Item a");
  });

  it("has a key for every priority, and one to take the mark back", () => {
    expect(["1", "2", "3", "4", "5", "0"].map(keyAction)).toEqual([
      { mark: "blocking_someone" },
      { mark: "needs_reply" },
      { mark: "can_wait" },
      { mark: "fyi" },
      { mark: "noise" },
      { mark: null },
    ]);
    expect(["j", "J", "ArrowDown"].map(keyAction)).toEqual(Array(3).fill({ move: 1 }));
    expect(["k", "K", "ArrowUp"].map(keyAction)).toEqual(Array(3).fill({ move: -1 }));
    expect(keyAction("Enter")).toEqual({ open: true });
    expect(["s", "S"].map(keyAction)).toEqual(Array(2).fill({ suggest: true }));
    expect(["r", "R"].map(keyAction)).toEqual(Array(2).fill({ reply: true }));
    expect(["6", "9", "x", "Escape", "Tab", " "].map(keyAction)).toEqual(Array(6).fill(null));
  });

  it("marks only where that changes something", () => {
    expect(canMark(b, "needs_reply")).toBe(false);
    expect(canMark(b, "noise")).toBe(true);
    expect(canMark(b, null)).toBe(false);
    const marked = item("m", { priority: "noise", by_rules: "needs_reply" });
    expect(canMark(marked, null)).toBe(true);
    expect(canMark(marked, "needs_reply")).toBe(true);
  });

  it("offers the priorities on the selected item only, and says how a mark went", () => {
    const marked = item("m", { priority: "noise", by_rules: "needs_reply" });
    const html = view({ ...list(a, marked), selected: marked.thread });
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html.match(/<fieldset/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Noise" aria-pressed="true"');
    expect(html).toContain('aria-label="Back to the rules"');
    const plain = view({ ...list(a, marked), selected: a.thread });
    expect(plain).not.toContain('aria-label="Back to the rules"');
    expect(show(a, marked)).not.toContain("<fieldset");
    const failed = view({ ...list(a), notice: { text: "Not moved.", failed: true } });
    expect(failed).toContain('role="status" data-failed="true">Not moved.');
    expect(view({ items: [], total: 0 })).not.toContain("<kbd");
  });
});

describe("suggestions", () => {
  const made = {
    ask: { text: "Kim wants **you** to fix the hose.", sources: ["talk/a2"] },
    reply: "Hi Kim, <b>[your answer]</b>",
    reply_dropped: false,
    model: "fake-model",
    generated_at: "2026-03-10T11:00:00Z",
  };
  const evidence = ["a", "a2"].map((id) => ({
    id: `talk/${id}`,
    provider: "Chatter",
    title: `Message ${id}`,
  }));
  /** The suggestion part of the one selected item. */
  const part = (more: Partial<TriageItemView>, ai?: Parameters<typeof view>[1]) => {
    const one = item("a", { evidence, ...more });
    const html = view({ items: [one, item("b")], total: 2, selected: one.thread }, ai);
    expect(html.match(/aria-label="AI suggestion"/g)).toHaveLength(1);
    return group(html, "AI suggestion") ?? "";
  };

  it("offers one on the selected item only, and says where the messages go", () => {
    expect(show(item("a"))).not.toContain("AI suggestion");
    const html = part({});
    expect(html).toContain('aria-label="Suggest"');
    expect(html).toContain("to Claude.");
    expect(html).not.toContain("disabled");
    // A reply is only promised where one can be given.
    expect(html).not.toContain("a reply to start from");
    expect(part({ can_reply: true })).toContain("a reply to start from");
  });

  it("explains why there is none with AI off, and waits until that is known", () => {
    const off = part({}, { enabled: false, reason: null, to: "Claude" });
    expect(off).toContain("disabled");
    expect(off).toContain("AI is off for this workspace.");
    expect(part({}, { enabled: false, reason: "Off for employers.", to: "" })).toContain(
      "Off for employers.",
    );
    expect(part({}, null)).toContain("disabled");
  });

  it("shows the ask with only the sources it follows from, and the reply as plain text", () => {
    const html = part({ suggestion: made, suggestion_run: { running: false, problem: null } });
    expect(html).toContain("Kim wants **you** to fix the hose.");
    expect(html).toContain("Open Message a2 from Chatter");
    expect(html).not.toContain("Open Message a from Chatter");
    expect(html).toContain("Hi Kim, &lt;b&gt;[your answer]&lt;/b&gt;");
    expect(html).toContain("It is not sent.");
    expect(html).toContain("Written by AI (fake-model)");
    expect(html).toContain('aria-label="Suggest again"');
  });

  it("says when the reply was thrown away, and nothing when none was wanted", () => {
    const dropped = part({ suggestion: { ...made, reply: null, reply_dropped: true } });
    expect(dropped).toContain("The reply was thrown away");
    const none = part({ suggestion: { ...made, reply: null } });
    expect(none).not.toContain("thrown away");
    expect(none).not.toContain("Suggested reply");
  });

  it("can be stopped while it runs, and keeps the earlier one next to a problem", () => {
    const problem = { reason: "failed", message: "It took too long." };
    const running = part({ suggestion_run: { running: true, problem } });
    expect(running).toContain("Writing a suggestion");
    expect(running).toContain(">Stop</button>");
    expect(running).not.toContain("It took too long.");
    const failed = part({ suggestion: made, suggestion_run: { running: false, problem } });
    expect(failed).toContain("The suggestion failed: It took too long.");
    expect(failed).toContain("Kim wants **you**");
  });

  it("has words of its own for every problem", () => {
    const said = ["no_sources", "nothing_asked", "nothing_traceable", "outdated", "failed"].map(
      (reason) => suggestionProblemText({ reason }),
    );
    expect(new Set(said).size).toBe(5);
    expect(said.filter((s) => s.includes("unknown error"))).toHaveLength(1);
  });
});

describe("replies", () => {
  const one = item("a", { can_reply: true });
  const draft = (text: string, of = one.id) => ({ [one.thread]: { text, item: of } });
  const page = (more: Partial<TriageItemView>, state: Partial<TriageState> = {}) =>
    view({ items: [{ ...one, ...more }, item("b")], total: 2, selected: one.thread, ...state });
  /** The reply's part: its button has the same name, and more after it. */
  const part = (...args: Parameters<typeof page>) =>
    page(...args)
      .split('aria-label="Reply">')[1]
      ?.split("</section>")[0] ?? "";
  /** The button that puts it in Approvals. */
  const submit = (html: string) => html.match(/<button[^>]*>Put in Approvals/)?.[0] ?? "";

  it("offers one where the connector drafts, with AI off too, and nowhere else", () => {
    expect(part({})).toContain('aria-keyshortcuts="R"');
    expect(part({})).toContain("Goes to Approvals first.");
    expect(page({ can_reply: false })).not.toContain('aria-label="Reply"');
    expect(show(one)).not.toContain('aria-label="Reply"');
    const off = view(
      { items: [one], total: 1, selected: one.thread },
      { enabled: false, reason: null, to: "" },
    );
    expect(off).toContain('aria-label="Reply"');
  });

  it("shows what was written as text, and says that nothing is sent yet", () => {
    const html = part({}, { drafts: draft("Fine by <b>me</b>") });
    expect(html).toContain("Fine by &lt;b&gt;me&lt;/b&gt;</textarea>");
    expect(html).toContain("Nothing is sent until you approve it");
    expect(submit(html)).not.toContain("disabled");
    expect(html).not.toContain("Still to fill in");
    expect(html).not.toContain("Something new came in");
  });

  it("cannot be handed in empty, twice, next to one that waits, or without a way", () => {
    const disabled = (...args: Parameters<typeof page>) => submit(part(...args));
    expect(disabled({}, { drafts: draft(" ") })).toContain("disabled");
    const drafts = draft("Yes");
    expect(disabled({}, { drafts, replying: one.thread })).toContain("disabled");
    expect(disabled({ reply_request: "r1" }, { drafts })).toContain("disabled");
    expect(disabled({ can_reply: false }, { drafts })).toContain("disabled");
    // What was written stays in sight.
    expect(part({ can_reply: false }, { drafts })).toContain("Yes</textarea>");
  });

  it("points at the gaps, and at a message newer than the draft", () => {
    const html = part({}, { drafts: draft("Hi, [your answer] by [day].", "talk/older") });
    expect(html).toContain(">[your answer]</button>");
    expect(html).toContain(">[day]</button>");
    expect(html).toContain("Something new came in");
    expect(gapsIn("a [day] b")).toEqual([{ at: 2, text: "[day]" }]);
    expect(gapsIn("[x] done, [ ] not, see [this](https://example.com), a[0]")).toEqual([]);
  });

  it("leads to the one that waits, and marks both kinds on items not selected", () => {
    const html = part({ reply_request: "r1" });
    expect(html).toContain("Open Approvals");
    expect(html).not.toContain('aria-keyshortcuts="R"');
    expect(show({ ...one, reply_request: "r1" })).toContain("Reply waits in Approvals");
    expect(view({ items: [one], total: 1, drafts: draft("Yes") })).toContain("Reply begun");
    expect(canBeginReply(one)).toBe(true);
    expect(canBeginReply({ ...one, reply_request: "r1" })).toBe(false);
    expect(canBeginReply(item("b"))).toBe(false);
  });

  it("starts from the suggested one, and says so when that takes the place of another", () => {
    const suggestion = {
      ask: { text: "Kim asks.", sources: [] },
      reply: "Hi Kim, [your answer]",
      reply_dropped: false,
      model: "fake-model",
      generated_at: "2026-03-10T11:00:00Z",
    };
    expect(page({ suggestion })).toContain("Start from this");
    expect(page({ suggestion }, { drafts: draft("Yes") })).toContain("Replace your reply with");
    expect(page({ suggestion, can_reply: false })).not.toContain("Start from this");
    expect(page({ suggestion, reply_request: "r1" })).not.toContain("Start from this");
  });

  it("keeps each draft by its thread, through a new list", () => {
    let state = stateOf({ items: [one], total: 1 });
    state = withDraft(state, one.thread, { text: "Yes", item: one.id });
    state = withDraft(state, "constructor", { text: "No", item: "talk/z" });
    state = withList(state, { items: [], total: 0 });
    expect(draftOf(state, one.thread)?.text).toBe("Yes");
    state = withDraft(state, one.thread, null);
    expect(draftOf(state, one.thread)).toBeUndefined();
    expect(draftOf(state, "constructor")?.text).toBe("No");
    expect(draftOf(state, "toString")).toBeUndefined();
  });

  it("says why one did not get there, in the connector's words where it has some", () => {
    const say = (code: string, detail?: string) =>
      replyFailureText(new DaemonError(409, code, detail));
    expect(say("reply_waiting")).toContain("waits there already");
    expect(say("reply_not_possible", "the talk is locked")).toContain("the talk is locked");
    expect(say("reply_not_possible")).toContain("cannot be answered");
    expect(say("bad_request", "zod says")).toBe("Not put in Approvals: the reply is too long.");
    expect(say("triage_item_changed")).toContain("something new came in");
    expect(say("unknown_triage_item")).toContain("no longer waits on you");
    expect(replyFailureText(new Error("x"))).toBe("Not put in Approvals. Request failed.");
  });
});

describe("reasons in words", () => {
  const say = (r: Parameters<typeof reasonText>[0], rules?: string) =>
    reasonText(r, { at: "2026-03-07T11:00:00Z" }, { rules, now: NOW });

  it("has words for every code", () => {
    // The codes of `TRIAGE_WEIGHTS` in core, which the browser does not load.
    const codes =
      "review_asked changes_asked unresolved question names_me direct invitation assigned one_recipient on_my_work handed_over bulk overdue due_today due_soon due_later waiting old elsewhere nothing_asked";
    const said = codes.split(" ").map((code) => say({ code, points: 1 }));
    expect(said.filter((s) => !/^[A-Z]/.test(s))).toEqual([]);
    expect(new Set(said).size).toBe(said.length);
  });

  it("counts full days, tells the owner's own marks, and shows a pack's text as it is", () => {
    expect(say({ code: "waiting", points: 6 })).toBe("Waiting for 3 days");
    expect(reasonText({ code: "waiting", points: 2 }, {})).toBe("Waiting");
    expect(say({ code: "marked", points: 0 }, "fyi")).toBe(
      'You put it here, the rules say "For your information"',
    );
    expect(say({ code: "marked", points: 0 })).toBe("You put it here");
    expect(say({ code: "marked_sender", points: -4 })).toContain("sender lower");
    expect(say({ code: "marked_signal", points: 1, signal: "question" })).toBe(
      'You put others like it higher ("Asks a question")',
    );
    expect(say({ code: "marked_signal", points: 1, signal: "constructor" })).toBe(
      "You put others like it higher",
    );
    expect(say({ code: "found", points: 5, text: "The pump <i>stopped</i>" })).toBe(
      "The pump <i>stopped</i>",
    );
    expect(say({ code: "to_string", points: 1 })).toBe("to string");
  });
});

it("is in the sidebar with a count of what somebody waits for, and in the palette", () => {
  const items = [
    item("a", { priority: "blocking_someone" }),
    item("b"),
    item("c", { priority: "can_wait" }),
    item("d", { priority: "fyi" }),
  ];
  expect(pressing(items)).toBe(2);
  expect(pressing(null)).toBe(0);
  const html = renderToString(
    <App
      client={new DaemonClient({ baseUrl: "", token: "t" })}
      stream={null}
      registry={new PanelRegistry()}
      initial={{
        workspaces: [{ id: "a", name: "A", type: "personal" }],
        current: "a",
        view: "triage",
        paletteOpen: true,
        triage: { items, total: 4 },
      }}
    />,
  );
  expect(html).toContain("2 waiting for you");
  expect(html).toContain("Go to Triage");
  expect(group(html, "Can wait")).toContain("Item c");
});
