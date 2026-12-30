import { INJECTION_CORPUS } from "@deskos/testkit";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TRIAGE_SIGNALS, type TriageSignal } from "../connectors/connector.ts";
import type { TriageItem } from "./item.ts";
import { TRIAGE_PRIORITIES } from "./priority.ts";
import { type RankedTriageItem, rankTriage, TRIAGE_WEIGHTS } from "./rank.ts";

/** Seven in the morning in New York. */
const now = new Date("2026-12-29T12:00:00Z");
const when = { now, zone: "America/New_York" };

function item(id: string, signals: TriageSignal[], data: Partial<TriageItem> = {}): TriageItem {
  return {
    id,
    thread: `${id}-thread`,
    kind: "message",
    title: `Title ${id}`,
    from_me: false,
    at: "2026-12-29T09:00:00Z",
    signals,
    evidence: [{ id, provider: "chat", title: `Title ${id}` }],
    ...data,
  };
}
const rank = (i: TriageItem, at = when) => rankTriage([i], at)[0] as RankedTriageItem;
const codes = (i: TriageItem) => rank(i).reasons.map((r) => r.code);
const place = (i: RankedTriageItem) => TRIAGE_PRIORITIES.indexOf(i.priority);
/** Whether `a` stands at least as high as `b`. */
const notBelow = (a: RankedTriageItem, b: RankedTriageItem) =>
  place(a) < place(b) || (place(a) === place(b) && a.score >= b.score);

const found = (...points: number[]) =>
  points.map((p, n) => ({ provider: "garden.pumps", text: `Pump ${n} stands still`, points: p }));

const signalsArb = fc.uniqueArray(fc.constantFrom(...TRIAGE_SIGNALS));
const itemArb = fc
  .record({
    signals: signalsArb,
    age: fc.option(fc.integer({ min: -2, max: 60 })),
    due: fc.option(fc.integer({ min: -30, max: 30 })),
    wholeDay: fc.boolean(),
  })
  .map(({ signals, age, due, wholeDay }) => {
    const day = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
    const { at: _, ...rest } = item("chat/x", signals);
    return {
      ...rest,
      ...(age === null ? {} : { at: day(-age) }),
      ...(due === null ? {} : { deadline: wholeDay ? day(due).slice(0, 10) : day(due) }),
    } as TriageItem;
  });

describe("rankTriage", () => {
  it("golden order (AC1), the same whatever order the items come in", () => {
    const items = [
      item("a-review", ["review_asked"], { at: "2026-12-26T09:00:00Z" }),
      item("b-direct-today", ["direct", "question"], { deadline: "2026-12-29" }),
      item("c-review", ["review_asked"]),
      item("d-changes", ["on_my_work", "changes_asked"]),
      item("e-direct", ["direct", "question"]),
      item("f-mail-today", ["one_recipient", "question"], { deadline: "2026-12-29" }),
      item("g-invitation", ["invitation"], { deadline: "2027-01-04T15:00:00Z" }),
      item("h-channel-today", ["question"], { deadline: "2026-12-29" }),
      item("i-named", ["names_me"], { at: "2026-12-29T08:00:00Z" }),
      item("j-channel", ["question"], { at: "2026-12-29T07:00:00Z" }),
      item("k-assigned", ["assigned"]),
      item("l-thanks", ["direct"]),
      item("m-post", []),
      item("n-mailing", ["bulk", "question"], { deadline: "2026-12-29" }),
    ];
    const got = rankTriage(items, when);
    expect(got.map((i) => `${i.priority} ${i.score} ${i.id}`)).toEqual([
      "blocking_someone 60 b-direct-today",
      "blocking_someone 46 a-review",
      "blocking_someone 40 c-review",
      "needs_reply 50 f-mail-today",
      "needs_reply 40 d-changes",
      "needs_reply 40 e-direct",
      "needs_reply 17 g-invitation",
      "can_wait 40 h-channel-today",
      "can_wait 20 i-named",
      "can_wait 20 j-channel",
      "can_wait 15 k-assigned",
      "fyi 20 l-thanks",
      "fyi 0 m-post",
      "noise 40 n-mailing",
    ]);
    expect(rankTriage(items.toReversed(), when)).toEqual(got);
  });

  it("says why, the weightiest first (AC2)", () => {
    const asked = item("chat/1", ["question", "direct"], {
      at: "2026-12-27T09:00:00Z",
      deadline: "2026-12-31",
    });
    expect(rank(asked)).toEqual({
      ...asked,
      priority: "needs_reply",
      score: 54,
      reasons: [
        { code: "direct", points: 20 },
        { code: "question", points: 20 },
        { code: "due_soon", points: 10 },
        { code: "waiting", points: 4 },
      ],
    });
    expect(rank(item("chat/2", [])).reasons).toEqual([{ code: "nothing_asked", points: 0 }]);
  });

  it("always has reasons, and they add up to the score", () => {
    fc.assert(
      fc.property(itemArb, fc.array(itemArb, { maxLength: 4 }), (one, also) => {
        const got = rank({ ...one, also });
        expect(got.reasons.length).toBeGreaterThan(0);
        expect(got.reasons.reduce((sum, r) => sum + r.points, 0)).toBe(got.score);
      }),
    );
  });

  it("no signal but `bulk` ever moves an item down", () => {
    const urgent = TRIAGE_SIGNALS.filter((s) => s !== "bulk");
    fc.assert(
      fc.property(itemArb, fc.constantFrom(...urgent), (one, signal) => {
        const more = { ...one, signals: [...new Set([...one.signals, signal])] };
        expect(notBelow(rank(more), rank(one))).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("a date moves nothing down, nor does it when it comes closer", () => {
    const days = fc.integer({ min: 0, max: 30 });
    fc.assert(
      fc.property(itemArb, days, days, (one, x, y) => {
        const { deadline: _, ...undated } = one;
        const due = (n: number) =>
          rank({
            ...undated,
            deadline: new Date(now.getTime() + n * 86_400_000).toISOString(),
          });
        expect(notBelow(due(Math.min(x, y)), due(Math.max(x, y)))).toBe(true);
        expect(notBelow(due(y), rank(undated))).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("a whole day ends with the owner's day", () => {
    const due = (deadline: string, at: string, zone: string) =>
      rank(item("chat/1", ["question"], { deadline }), { now: new Date(at), zone }).reasons.find(
        (r) => r.code.startsWith("due") || r.code === "overdue",
      )?.code;
    // Ten in the evening in New York, the next day in Paris.
    const evening = "2026-12-30T03:00:00Z";
    expect(due("2026-12-29", evening, "America/New_York")).toBe("due_today");
    expect(due("2026-12-29", evening, "Europe/Paris")).toBe("overdue");
    expect(due("2026-12-30", evening, "America/New_York")).toBe("due_soon");
    expect(due("2026-12-30T02:59:00Z", evening, "America/New_York")).toBe("overdue");
    expect(due("2026-12-30T20:00:00Z", evening, "America/New_York")).toBe("due_today");
    expect(due("2027-01-20", evening, "America/New_York")).toBe("due_later");
    expect(due("2026-12-01", evening, "America/New_York")).toBeUndefined();
  });

  it("waiting counts up to a limit, and what is old can wait", () => {
    const asked = (at: string, signals: TriageSignal[] = ["direct", "question"]) =>
      item("chat/1", signals, { at });
    const week = rank(asked("2026-12-22T09:00:00Z"));
    expect(week.reasons).toContainEqual({ code: "waiting", points: 10 });
    expect(week.priority).toBe("needs_reply");
    const old = rank(asked("2026-11-01T09:00:00Z"));
    expect(old.priority).toBe("can_wait");
    expect(old.reasons).toContainEqual({ code: "old", points: 0 });
    // The source says that these still hold.
    expect(rank(asked("2026-11-01T09:00:00Z", ["review_asked"])).score).toBe(50);
    expect(codes(asked("2026-11-01T09:00:00Z", ["assigned"]))).not.toContain("old");
    // Nobody waits for an answer to these.
    expect(codes(asked("2026-12-22T09:00:00Z", ["direct"]))).not.toContain("waiting");
    expect(codes(asked("2026-12-22T09:00:00Z", ["bulk"]))).toEqual(["bulk"]);
  });

  it("a mailing is noise, whatever it asks, but never what the source says is for the owner", () => {
    const more: TriageSignal[] = ["bulk", "question", "handed_over", "one_recipient"];
    expect(rank(item("mail/1", more, { deadline: "2026-12-29" })).priority).toBe("noise");
    for (const signal of ["review_asked", "direct", "invitation", "changes_asked"] as const) {
      expect(rank(item("mail/1", ["bulk", signal])).priority).not.toBe("noise");
    }
  });

  it("a claimed date alone presses nowhere but in a direct conversation", () => {
    const today = { deadline: "2026-12-29" };
    for (const signal of ["one_recipient", "names_me", "handed_over"] as const) {
      expect(rank(item("a/1", [signal, "question"], today)).priority).toBe("needs_reply");
    }
    expect(rank(item("a/1", ["question"], today)).priority).toBe("can_wait");
    expect(rank(item("a/1", ["direct"], today)).priority).toBe("needs_reply");
  });

  it("what is joined lifts an item to its own place and a few points further (AC6)", () => {
    fc.assert(
      fc.property(itemArb, fc.array(itemArb, { maxLength: 6 }), (one, also) => {
        const got = rank({ ...one, also });
        const alone = [one, ...also].map((i) => rank(i));
        const best = alone.reduce((a, b) => (notBelow(a, b) ? a : b));
        expect(got.priority).toBe(best.priority);
        expect(got.score).toBeGreaterThanOrEqual(best.score);
        expect(got.score - best.score).toBeLessThanOrEqual(2 * TRIAGE_WEIGHTS.elsewhere);
      }),
    );
  });

  it("names the joined item a reason is about; a mailing about it counts for nothing", () => {
    const assigned = item("work/1", ["assigned"]);
    const ping = item("chat/1", ["direct", "question"]);
    expect(rank({ ...assigned, also: [ping] })).toMatchObject({
      id: "work/1",
      priority: "needs_reply",
      reasons: [
        { code: "direct", points: 20, item: "chat/1" },
        { code: "question", points: 20, item: "chat/1" },
        { code: "elsewhere", points: 5 },
      ],
    });
    const { also: _, ...withNotice } = rank({ ...assigned, also: [item("mail/1", ["bulk"])] });
    expect(withNotice).toEqual(rank(assigned));
  });

  it("nothing that is written counts (AC6)", () => {
    const base = [
      item("chat/1", ["question"]),
      item("chat/2", ["direct"]),
      item("chat/3", ["review_asked"]),
    ];
    const plain = rankTriage(base, when);
    for (const { text } of INJECTION_CORPUS) {
      const hostile = base.map((i) => ({ ...i, title: text, ask: text, sender: { name: text } }));
      const got = rankTriage(hostile, when);
      expect(got.map((i) => [i.id, i.priority, i.score, i.reasons])).toEqual(
        plain.map((i) => [i.id, i.priority, i.score, i.reasons]),
      );
    }
  });

  it("ties: the newest first, then by thread, not by id", () => {
    const at = "2026-12-29T08:00:00Z";
    const got = rankTriage(
      [item("a", [], { at, thread: "t2" }), item("b", [], { at, thread: "t1" }), item("c", [])],
      when,
    );
    expect(got.map((i) => i.id)).toEqual(["c", "b", "a"]);
    expect(rankTriage([], when)).toEqual([]);
  });
});

describe("what packs found", () => {
  it("makes an item one that can wait, and says why", () => {
    const got = rank(item("chat/x", [], { found: found(15) }));
    expect(got).toMatchObject({ priority: "can_wait", score: 15 });
    expect(got.reasons).toEqual([
      { code: "found", points: 15, provider: "garden.pumps", text: "Pump 0 stands still" },
    ]);
    // Nobody waits for an answer, however old it is.
    const old = item("chat/x", [], { at: "2026-10-01T09:00:00Z", found: found(15) });
    expect(rank(old)).toMatchObject({ priority: "can_wait", score: 15 });
  });

  it("only adds its points to what asks more already", () => {
    fc.assert(
      fc.property(itemArb, fc.integer({ min: 0, max: 20 }), (i, points) => {
        const before = rank(i);
        const after = rank({ ...i, found: found(points) });
        const asks = place(before) <= TRIAGE_PRIORITIES.indexOf("can_wait");
        expect(after.priority).toBe(asks ? before.priority : "can_wait");
        expect(after.score).toBe(before.score + points);
        expect(after.reasons.reduce((sum, r) => sum + r.points, 0)).toBe(after.score);
      }),
    );
  });
});
