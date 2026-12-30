import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaemonClient, type TriageItemView } from "../api/client.ts";
import { PanelRegistry } from "../panels/registry.ts";
import { App } from "./App.tsx";
import { formatDay } from "./format.ts";
import { pressing, reasonText, type TriageState, TriageView } from "./triage.tsx";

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

const view = (state: Partial<TriageState>) =>
  renderToString(
    <TriageView state={{ items: null, total: 0, error: null, ...state }} onOpen={() => {}} />,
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
