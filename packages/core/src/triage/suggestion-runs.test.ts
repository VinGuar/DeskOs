import { afterEach, describe, expect, it } from "vitest";
import { AiDisabledError } from "../ai-switch.ts";
import type { SyncedItemsListener } from "../connectors/synced-items.ts";
import type { TriageItem } from "./item.ts";
import type { RankedTriageItem } from "./rank.ts";
import type { SuggestionResult } from "./suggest.ts";
import {
  NoSuchTriageItemError,
  SuggestionBusyError,
  SuggestionRuns,
  type SuggestionRunsOptions,
  TriageItemChangedError,
} from "./suggestion-runs.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const evidence = (...ids: string[]) => ids.map((id) => ({ id, provider: "Chat", title: "Sam" }));
const waiting = (id: string, more: Partial<TriageItem> = {}): RankedTriageItem => ({
  id,
  thread: "one/plans",
  kind: "message",
  title: "Sam",
  from_me: false,
  signals: [],
  evidence: evidence(id),
  priority: "needs_reply",
  score: 0,
  reasons: [{ code: "asks", points: 0 } as never],
  ...more,
});
const made = (text = "Sam wants the plans."): SuggestionResult => ({
  status: "made",
  reply_dropped: false,
  suggestion: {
    derived: true,
    model: "m",
    prompt_version: "p",
    generated_at: "2026-01-01T00:00:00.000Z",
    source_ids: ["one/a"],
    thread: "one/plans",
    item: "one/a",
    ask: { text, sources: ["one/a"] },
    reply: "Hi Sam, [your answer]",
  },
});

function setup(suggest: SuggestionRunsOptions["suggester"]["suggest"], aiEnabled = true) {
  const state = { list: [waiting("one/a")], told: 0, unsubscribed: false, broken: false };
  const errors: unknown[] = [];
  let listener: SyncedItemsListener = () => {};
  const runs = new SuggestionRuns({
    items: {
      subscribe: (l) => {
        listener = l;
        return () => {
          state.unsubscribed = true;
        };
      },
    },
    list: {
      read: async () => {
        if (state.broken) throw new Error("disk gone");
        return state.list;
      },
    },
    suggester: { suggest, aiEnabled },
    onChange: () => state.told++,
    onError: (e) => errors.push(e),
  });
  cleanups.push(() => runs.close());
  const at = (id = "one/a") => runs.follow(state.list).get(id);
  const ask = (item = "one/a", thread = "one/plans") => runs.start({ thread, item });
  const ended = (id = "one/a") =>
    expect.poll(() => at(id)?.running ?? false, { timeout: 10_000 }).toBe(false);
  const changed: SyncedItemsListener = (id, sources) => listener(id, sources);
  return { runs, state, errors, at, ask, ended, changed };
}

/** Answers only when stopped. */
const untilStopped = (_i: unknown, signal: AbortSignal) =>
  new Promise<SuggestionResult>((resolve) => {
    signal.addEventListener("abort", () =>
      resolve({ status: "failed", reason: "cancelled", message: "cancelled" }),
    );
  });

it("tells when one begins and ends, and gives it with its item", async () => {
  const s = setup(async () => made());
  expect(s.at()).toBeUndefined();
  await s.ask();
  expect(s.state.told).toBe(1);
  expect(s.at()).toEqual({ running: true, problem: null, made: null });
  await s.ended();
  expect(s.state.told).toBe(2);
  expect(s.at()).toMatchObject({
    running: false,
    problem: null,
    made: { reply_dropped: false, suggestion: { ask: { text: "Sam wants the plans." } } },
  });
});

it("says why there is none, and keeps the earlier one until there is a new one", async () => {
  const results: SuggestionResult[] = [
    { status: "none", reason: "nothing_asked" },
    made("First."),
    { status: "failed", reason: "timed_out", message: "too slow" },
    made("Second."),
  ];
  const s = setup(async () => results.shift() ?? made());
  const next = async () => {
    await s.ask();
    await s.ended();
    return [s.at()?.problem, s.at()?.made?.suggestion.ask.text];
  };
  expect(await next()).toEqual([{ reason: "nothing_asked" }, undefined]);
  expect(await next()).toEqual([null, "First."]);
  expect(await next()).toEqual([
    { reason: "failed", failure: "timed_out", message: "too slow" },
    "First.",
  ]);
  expect(await next()).toEqual([null, "Second."]);
});

it("reports one that broke", async () => {
  const s = setup(() => Promise.reject(new Error("audit log gone")));
  await s.ask();
  await s.ended();
  expect(s.at()?.problem).toMatchObject({ reason: "failed", failure: "crashed" });
  expect(s.errors).toHaveLength(1);
});

it("refuses what is gone, what has moved on, a second one, and AI off", async () => {
  const s = setup(untilStopped);
  await expect(s.ask("one/a", "one/other")).rejects.toThrow(NoSuchTriageItemError);
  await expect(s.ask("one/b")).rejects.toThrow(TriageItemChangedError);
  const both = await Promise.allSettled([s.ask(), s.ask()]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  await expect(s.ask()).rejects.toThrow(SuggestionBusyError);

  const refused: string[] = [];
  const off = setup(async (item) => {
    refused.push(item.id);
    throw new AiDisabledError("a suggested reply");
  }, false);
  await expect(off.ask()).rejects.toThrow(AiDisabledError);
  expect(refused).toEqual(["one/a"]);
  expect(off.at()).toBeUndefined();
  expect(off.state.told).toBe(0);
});

it("stops the one it is told to, which is no problem", async () => {
  const s = setup(untilStopped);
  s.state.list.push(waiting("two/a", { thread: "two/x" }));
  await s.ask();
  await s.ask("two/a", "two/x");
  expect(s.runs.cancel("one/a")).toBe(true);
  await s.ended();
  expect(s.at()).toEqual({ running: false, problem: null, made: null });
  expect(s.at("two/a")?.running).toBe(true);
  expect(s.runs.cancel("one/a")).toBe(false);
  expect(s.runs.cancel("one/none")).toBe(false);
});

it("stops them all when it closes, and starts none after", async () => {
  const s = setup(untilStopped);
  await s.ask();
  await s.runs.close();
  expect(s.state.unsubscribed).toBe(true);
  expect(s.at()).toBeUndefined();
  await expect(s.ask()).rejects.toThrow("closing");
});

describe("a suggestion ends with what it was made from", () => {
  async function kept() {
    const s = setup(async () => made());
    await s.ask();
    await s.ended();
    expect(s.at()?.made).not.toBeNull();
    return s;
  }

  it("goes at once when a message changes or the connector is cleared, and only then", async () => {
    const s = await kept();
    s.changed("one", ["b"]);
    s.changed("on", null);
    s.changed("two", ["a"]);
    expect(s.at()?.made).toBeTruthy();
    s.changed("one", ["b", "a"]);
    expect(s.at()).toBeUndefined();

    const t = await kept();
    t.changed("one", null);
    expect(t.at()).toBeUndefined();
  });

  it("goes when the thread moves on, also when it is still shown as the same item", async () => {
    const more = await kept();
    more.state.list = [waiting("one/a", { evidence: evidence("one/a", "one/b") })];
    expect(more.at()).toBeUndefined();
    more.state.list = [waiting("one/a")];
    expect(more.at()).toBeUndefined();

    const answered = await kept();
    answered.state.list = [];
    expect(answered.runs.follow([]).size).toBe(0);
    answered.state.list = [waiting("one/a")];
    expect(answered.at()).toBeUndefined();
  });

  it("stays when only something from another place joins", async () => {
    const s = await kept();
    s.state.list = [
      waiting("one/a", { evidence: evidence("one/a", "two/x"), also: [waiting("two/x")] }),
    ];
    expect(s.at()?.made).toBeTruthy();
    s.changed("two", ["x"]);
    expect(s.at()?.made).toBeTruthy();
  });

  it("stops one being made when its message changes, and says so", async () => {
    const s = setup(untilStopped);
    await s.ask();
    s.changed("one", ["a"]);
    await s.ended();
    expect(s.at()).toEqual({ running: false, problem: { reason: "outdated" }, made: null });
  });

  it("keeps no answer that comes after the thread moved on", async () => {
    let answer: (r: SuggestionResult) => void = () => {};
    const s = setup(() => new Promise((resolve) => (answer = resolve)));
    await s.ask();
    await Promise.resolve();
    s.state.list = [waiting("one/a", { evidence: evidence("one/a", "one/b") })];
    expect(s.at()).toEqual({ running: true, problem: null, made: null });
    answer(made());
    await s.ended();
    expect(s.at()).toEqual({ running: false, problem: { reason: "outdated" }, made: null });

    await s.ask();
    await Promise.resolve();
    s.state.list = [];
    answer(made());
    await expect.poll(() => s.state.told, { timeout: 10_000 }).toBe(4);
    s.state.list = [waiting("one/a")];
    expect(s.at()).toBeUndefined();
  });

  it("keeps nothing it cannot check against the list", async () => {
    const s = setup(async () => {
      s.state.broken = true;
      return made();
    });
    await s.ask();
    await s.ended();
    expect(s.at()).toMatchObject({ made: null, problem: { failure: "crashed" } });
  });
});
