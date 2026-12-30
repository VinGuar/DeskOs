import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type BriefFactView,
  type BriefView,
  DaemonClient,
  DaemonError,
  type ModeEntryView,
  type WorkItemView,
} from "../api/client.ts";
import { PanelRegistry } from "../panels/registry.ts";
import { App, type AppProps } from "./App.tsx";
import { formatDay } from "./format.ts";
import {
  BriefPage,
  firstLine,
  matchingMode,
  type RestoreControls,
  type SummaryControls,
  summaryProblemText,
  WorkView,
  workErrorText,
  workLabels,
} from "./work.tsx";

const labels = workLabels(null);
const nothing = () => {};

const item = (more: Partial<WorkItemView> = {}): WorkItemView => ({
  id: "w1",
  title: "Repair the pond",
  status: "in_progress",
  path: "Work/Pond.md",
  ...more,
});

const fact = (value: string, more: Partial<BriefFactView> = {}): BriefFactView => ({
  provider: "garden.diary",
  label: "Diary",
  value,
  ...more,
});

const brief = (more: Partial<BriefView> = {}): BriefView => ({
  work_item: item(),
  captured_at: "2026-01-02T09:00:00Z",
  last: null,
  state: [],
  blocking: [],
  next: null,
  summary: null,
  ...more,
});

const mode = (id: string, name: string): ModeEntryView => ({
  mode: { id, name, layout: [] },
  source: "saved",
  hotkey: null,
});

const page = (
  b: BriefView | null,
  error: string | null = null,
  restore: Partial<RestoreControls> = {},
  summary: Partial<SummaryControls> = {},
) =>
  renderToString(
    <BriefPage
      brief={b}
      error={error}
      labels={labels}
      restore={{
        modes: [],
        saving: null,
        isOpening: false,
        onChoose: nothing,
        onRestore: nothing,
        ...restore,
      }}
      summary={{
        ai: { enabled: true, reason: null, to: "Fake model" },
        run: { running: false, problem: null },
        isAsked: false,
        error: null,
        onStart: nothing,
        onStop: nothing,
        ...summary,
      }}
      onBack={nothing}
      onOpenSource={nothing}
    />,
  );

const list = (state: Partial<Parameters<typeof WorkView>[0]["state"]>) =>
  renderToString(
    <WorkView
      state={{
        items: null,
        total: 0,
        error: null,
        openId: null,
        brief: null,
        briefError: null,
        savingMode: null,
        summaryRun: null,
        summaryAsked: false,
        summaryError: null,
        ...state,
      }}
      labels={labels}
      onOpen={nothing}
    />,
  );

/** One part of the brief, from its heading to the end of its section. */
const part = (html: string, title: string): string | null =>
  html.split(`aria-label="${title}"`)[1]?.split("</section>")[0] ?? null;

describe("the list", () => {
  it("shows each item's status, priority, and due day, in the order given", () => {
    const html = list({
      items: [item({ due: "2026-03-04", priority: "high" }), item({ id: "w2", title: "Fence" })],
      total: 2,
    });
    expect(html).toContain("In progress");
    expect(html).toContain("High");
    expect(html).toContain(formatDay("2026-03-04"));
    expect(html.indexOf("Repair the pond")).toBeLessThan(html.indexOf("Fence"));
    expect(html).not.toContain("Showing");
  });

  it("says when it was cut short, when it is empty, and when it failed", () => {
    expect(list({ items: [item()], total: 9 })).toContain("Showing 1 of 9.");
    expect(list({ items: [], total: 0 })).toContain("No work items yet");
    expect(list({})).toContain("Loading");
    const failed = list({ error: "Request failed (x)." });
    expect(failed).toContain("Request failed (x).");
    expect(failed).not.toContain("Loading");
    // What was known stays.
    expect(list({ items: [item()], total: 1, error: "No." })).toContain("Repair the pond");
  });
});

describe("the brief", () => {
  it("puts every fact in its part, with what the next step follows from", () => {
    const liner = fact("The liner has not come", { label: "Delivery" });
    const html = page(
      brief({
        last: fact("Drained it"),
        blocking: [liner],
        next: { text: "Call the shop", because: liner },
        state: [fact("Two fish", { source: { kind: "note", id: "Fish.md" } })],
      }),
    );
    expect(part(html, "Last thing done")).toContain("Drained it");
    expect(part(html, "In the way")).toContain("The liner has not come");
    expect(part(html, "Next step")).toContain("Call the shop");
    expect(part(html, "Next step")).toContain("Because of Delivery: The liner has not come");
    expect(part(html, "Where it stands")).toContain('aria-label="Open Diary: Two fish"');
    // Without a source there is nothing to open.
    expect(part(html, "Last thing done")).not.toContain("<button");
    expect(html).toContain("Facts last changed");
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("shows facts as plain text, and keeps their line breaks", () => {
    const html = page(brief({ state: [fact("<b>bold</b> **x**"), fact("one\ntwo")] }));
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt; **x**");
    expect(html).toContain('<pre class="dk-pre">one\ntwo</pre>');
  });

  it("says so when an item is marked blocked and no fact tells by what", () => {
    const blocked = brief({ work_item: item({ status: "blocked" }) });
    expect(part(page(blocked), "In the way")).toContain("marked blocked");
    expect(part(page({ ...blocked, captured_at: null }), "In the way")).toContain("marked blocked");
    expect(part(page(brief()), "In the way")).toContain("Nothing known.");
  });

  it("asks nothing of the owner for finished work", () => {
    for (const status of ["done", "cancelled"]) {
      const html = page(brief({ work_item: item({ status }) }));
      expect(part(html, "In the way")).toBeNull();
      expect(part(html, "Next step")).toBeNull();
      expect(part(html, "Where it stands")).not.toBeNull();
    }
  });

  it("tells nothing gathered yet from nothing known", () => {
    const html = page(brief({ captured_at: null }));
    expect(html).toContain("Nothing was gathered for this work item yet.");
    expect(part(html, "Last thing done")).toBeNull();
    expect(part(html, "Where it stands")).toBeNull();
  });

  it("keeps the brief on screen when a later read failed", () => {
    const html = page(brief(), "The daemon did not answer.");
    expect(html).toContain("The daemon did not answer.");
    expect(html).toContain("Repair the pond");
    expect(page(null, "Gone.")).not.toContain("Loading");
    expect(page(null)).toContain("Loading");
  });
});

describe("restore", () => {
  const two = [mode("desk", "Garden desk"), mode("write", "Writing")];
  /** The button's tag, and the option that is picked. */
  const button = (html: string) => html.match(/<button[^>]*dk-btn-primary[^>]*>/)?.[0] ?? null;
  const picked = (html: string) => html.match(/<option[^>]*selected=""[^>]*>([^<]*)/)?.[1];

  it("opens the chosen mode, else the only one, else none", () => {
    expect(matchingMode({ mode: "write" }, two)?.id).toBe("write");
    expect(matchingMode({}, two)).toBeNull();
    expect(matchingMode({}, two.slice(0, 1))?.id).toBe("desk");
    // One that is gone is not swapped for another.
    expect(matchingMode({ mode: "gone" }, two.slice(0, 1))).toBeNull();
    expect(matchingMode({ mode: "desk" }, null)).toBeNull();
  });

  it("shows the choice, and can be pressed only when it leads somewhere", () => {
    const chosen = brief({ work_item: item({ mode: "write" }) });
    expect(picked(page(chosen, null, { modes: two }))).toBe("Writing");
    expect(button(page(chosen, null, { modes: two }))).not.toContain("disabled");
    expect(button(page(brief(), null, { modes: two }))).toContain("disabled");
    expect(picked(page(brief(), null, { modes: two.slice(0, 1) }))).toBe(
      "The only one: Garden desk",
    );
    const gone = page(brief({ work_item: item({ mode: "old" }) }), null, { modes: two });
    expect(picked(gone)).toBe("old (gone)");
    expect(button(gone)).toContain("disabled");
    // While a choice is saved, and while a mode opens.
    const saving = page(chosen, null, { modes: two, saving: { mode: "desk" } });
    expect(picked(saving)).toBe("Garden desk");
    expect(button(saving)).toContain("disabled");
    expect(button(page(chosen, null, { modes: two, isOpening: true }))).toContain("disabled");
  });

  it("is left out without modes, before they are known, and for finished work", () => {
    expect(button(page(brief()))).toBeNull();
    expect(button(page(brief(), null, { modes: null }))).toBeNull();
    const done = brief({ work_item: item({ status: "done", mode: "desk" }) });
    expect(button(page(done, null, { modes: two }))).toBeNull();
  });
});

describe("the summary", () => {
  const made = {
    model: "small-model",
    generated_at: "2026-01-02T10:00:00Z",
    claims: [
      {
        text: "The <b>pond</b> is empty.",
        because: [
          fact("Drained it\nand cleaned it"),
          fact("Repair the pond", {
            label: "The work item",
            source: { kind: "work-item", id: "w1" },
          }),
        ],
      },
    ],
  };
  const summary = (b: Partial<BriefView> = {}, controls: Partial<SummaryControls> = {}) =>
    part(page(brief(b), null, {}, controls), "Summary") ?? "";
  const button = (html: string, name: string) =>
    html.match(new RegExp(`<button[^>]*>${name}</button>`))?.[0] ?? null;

  it("is marked as written by AI, with the facts of each sentence, and all facts below", () => {
    const html = page(brief({ summary: made, state: [fact("Two fish")] }));
    const shown = part(html, "Summary") ?? "";
    expect(shown).toContain("The &lt;b&gt;pond&lt;/b&gt; is empty.");
    expect(shown).toContain("Written by AI (small-model), ");
    expect(shown).toContain('dateTime="2026-01-02T10:00:00Z"');
    // Without a source there is nothing to open.
    expect(shown).toContain("<li>Diary: Drained it</li>");
    expect(shown).toContain('aria-label="Open The work item: Repair the pond"');
    expect(button(shown, "Summarize again")).not.toContain("disabled");
    expect(html.indexOf("Two fish")).toBeGreaterThan(html.indexOf("Written by AI"));
  });

  it("says where the facts go before it is asked for", () => {
    const html = summary();
    expect(button(html, "Summarize")).not.toContain("disabled");
    expect(html).toContain("Sends the facts below to Fake model.");
    expect(html).not.toContain("Written by AI");
  });

  it("cannot be asked for with AI off, but one made earlier stays", () => {
    const off = { ai: { enabled: false, reason: "AI is off. Turn it on.", to: "Fake model" } };
    expect(button(summary({}, off), "Summarize")).toContain("disabled");
    expect(summary({}, off)).toContain("AI is off. Turn it on.");
    expect(summary({}, off)).not.toContain("Sends");
    expect(summary({ summary: made }, off)).toContain("Written by AI");
    const silent = { ai: { ...off.ai, reason: null } };
    expect(summary({}, silent)).toContain("AI is off for this workspace.");
  });

  it("waits until it is known whether AI is on and one is being made", () => {
    for (const unknown of [{ ai: null }, { run: null }, { isAsked: true }]) {
      expect(button(summary({}, unknown), "Summarize")).toContain("disabled");
    }
  });

  it("can be stopped while it is written, and keeps the one before", () => {
    const run = { running: true, problem: null };
    const html = summary({ summary: made }, { run });
    expect(html).toContain("Writing a summary");
    expect(html).toContain("Written by AI");
    expect(button(html, "Stop")).not.toContain("disabled");
    expect(html).not.toContain("Summarize");
    expect(button(summary({}, { run, isAsked: true }), "Stop")).toContain("disabled");
  });

  it("says why there is none, or why the click did nothing", () => {
    const run = { running: false, problem: { reason: "outdated" } };
    expect(summary({}, { run })).toContain("The facts changed");
    expect(summary({}, { error: "The daemon did not answer." })).toContain("did not answer");
    expect(summaryProblemText({ reason: "no_facts" })).toContain("no facts");
    expect(summaryProblemText({ reason: "nothing_traceable" })).toContain("traced");
    expect(summaryProblemText({ reason: "failed", message: "it took too long" })).toBe(
      "The summary failed: it took too long",
    );
    expect(summaryProblemText({ reason: "failed" })).toContain("unknown error");
  });

  it("is left out while nothing was gathered", () => {
    expect(part(page(brief({ captured_at: null })), "Summary")).toBeNull();
  });
});

it("cuts a long first line, and reads a day as that day", () => {
  expect(firstLine("\none\r\ntwo")).toBe("one");
  expect(firstLine("x".repeat(101))).toBe(`${"x".repeat(97)}...`);
  expect(formatDay("2026-03-04")).toBe(new Date(2026, 2, 4).toLocaleDateString());
  expect(formatDay("2026-03-04", true)).toBe(new Date(2026, 2, 4).toLocaleDateString());
  expect(formatDay("2026-03-04T10:00:00Z", true)).toBe(
    new Date("2026-03-04T10:00:00Z").toLocaleString(),
  );
  expect(formatDay("someday")).toBe("someday");
});

it("explains what went wrong", () => {
  expect(workErrorText(new DaemonError(404, "unknown_work_item"))).toContain("no longer");
  expect(workErrorText(new DaemonError(0, "network"))).toContain("did not answer");
  expect(workErrorText(new DaemonError(409, "ai_disabled"))).toContain("AI is off");
  expect(workErrorText(new DaemonError(500, "odd"))).toBe("Request failed (odd).");
  expect(workErrorText(new Error("x"))).toBe("Request failed.");
});

describe("in the shell", () => {
  const app = (initial: NonNullable<AppProps["initial"]>) =>
    renderToString(
      <App
        client={new DaemonClient({ baseUrl: "", token: "t" })}
        stream={null}
        registry={new PanelRegistry()}
        initial={{
          workspaces: [{ id: "a", name: "A", type: "personal" }],
          current: "a",
          vocabulary: { work_item: { singular: "Chore", plural: "Chores" } },
          ...initial,
        }}
      />,
    );

  it("uses the workspace's words, and lists unfinished items as commands", () => {
    const items = [item(), item({ id: "w2", title: "Paint the fence", status: "done" })];
    const html = app({ view: "home", paletteOpen: true, work: { items, total: 2 } });
    expect(html).toContain("<span>Chores</span>");
    expect(html).toContain("Go to Chores");
    expect(html).toContain("Chore: Repair the pond");
    expect(html).not.toContain("Paint the fence");
  });

  it("offers to restore an item whose mode is known", () => {
    const items = [item({ mode: "desk" }), item({ id: "w2", title: "Mow" })];
    const modes = { modes: [mode("desk", "Garden desk"), mode("write", "Writing")] };
    const html = app({ view: "home", paletteOpen: true, work: { items, total: 2 }, modes });
    expect(html).toContain("Restore: Repair the pond");
    expect(html).not.toContain("Restore: Mow");
  });

  it("shows the list, or the open brief", () => {
    expect(app({ view: "work", work: { items: [], total: 0 } })).toContain("No chores yet");
    const open = app({ view: "work", work: { openId: "w1", brief: brief() } });
    expect(open).toContain('aria-label="Where you left off"');
    expect(open).toContain("Repair the pond");
  });
});
