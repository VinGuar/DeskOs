import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TRIAGE_SIGNALS, type TriageSignal } from "../connectors/connector.ts";
import {
  FEEDBACK_WEIGHTS,
  MAX_LEARNED_MARKS,
  markTriage,
  type TriageMark,
  triageMarkSchema,
} from "./feedback.ts";
import type { TriageItem } from "./item.ts";
import { joinSources } from "./join.ts";
import { TRIAGE_PRIORITIES, type TriagePriority } from "./priority.ts";
import { type RankedTriageItem, rankTriage } from "./rank.ts";
import { foldThreads } from "./thread.ts";

const now = new Date("2026-12-29T12:00:00Z");
const zone = "America/New_York";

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
const from = (id: string) => ({ sender: { name: "Sam", id } });
const rank = (i: TriageItem, marks: TriageMark[] = [], at = now) =>
  rankTriage([i], { now: at, zone, marks })[0] as RankedTriageItem;
function mark(i: TriageItem, priority: TriagePriority, at = now): TriageMark {
  const made = markTriage(rank(i), priority, at);
  if (made === null) throw new Error("the rules have it there already");
  return made;
}
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const learned = (i: RankedTriageItem) => i.reasons.filter((r) => r.code.startsWith("marked_"));

describe("the owner's mark on an item", () => {
  it("puts it where the owner said, and says so first", () => {
    const asked = item("chat/1", ["direct", "question"], from("U1"));
    const noise = mark(asked, "noise");
    expect(noise).toEqual({
      thread: "chat/1-thread",
      item: "chat/1",
      priority: "noise",
      was: "needs_reply",
      sender: "chat/u1",
      signals: ["direct", "question"],
      at: now.toISOString(),
    });
    expect(triageMarkSchema.parse(noise)).toEqual(noise);
    // The points stay those of the rules: the mark does not teach about itself.
    expect(rank(asked, [noise])).toEqual({
      ...asked,
      priority: "noise",
      by_rules: "needs_reply",
      score: 40,
      reasons: [
        { code: "marked", points: 0 },
        { code: "direct", points: 20 },
        { code: "question", points: 20 },
      ],
    });
    expect(rank(asked)).not.toHaveProperty("by_rules");
  });

  it("can put anything anywhere", () => {
    for (const signals of [["review_asked"], ["question"], [], ["bulk"]] as TriageSignal[][]) {
      const one = item("a/1", signals);
      for (const priority of TRIAGE_PRIORITIES) {
        const made = markTriage(rank(one), priority, now);
        expect(rank(one, made ? [made] : []).priority).toBe(priority);
      }
    }
  });

  it("is measured against the rules, also when the item is marked already", () => {
    const asked = item("chat/1", ["direct", "question"]);
    const marked = rank(asked, [mark(asked, "noise")]);
    expect(markTriage(marked, "fyi", now)).toMatchObject({ priority: "fyi", was: "needs_reply" });
    // Where the rules have it is no mark at all.
    expect(markTriage(marked, "needs_reply", now)).toBeNull();
  });

  it("the newest of a thread counts, whatever order they come in", () => {
    const asked = item("chat/1", ["question"]);
    const marks = [mark(asked, "noise"), mark(asked, "needs_reply", later(1))];
    expect(rank(asked, marks).priority).toBe("needs_reply");
    expect(rank(asked, marks.toReversed())).toEqual(rank(asked, marks));
  });

  it("never keeps down what presses more than it did", () => {
    const asked = item("chat/1", ["direct", "question"], { deadline: "2027-01-08" });
    const low = mark(asked, "can_wait");
    expect(rank(asked, [low]).priority).toBe("can_wait");
    const due = rank(asked, [low], new Date("2027-01-08T12:00:00Z"));
    expect(due.priority).toBe("blocking_someone");
    expect(due).not.toHaveProperty("by_rules");
    // One that was put higher stays at least there.
    const post = item("chat/2", []);
    const high = mark(post, "needs_reply");
    expect(rank({ ...post, signals: ["question"] }, [high]).priority).toBe("needs_reply");
    expect(rank({ ...post, signals: ["review_asked"] }, [high]).priority).toBe("blocking_someone");
  });

  it("ends with an answer, and a new question ends one that put the thread lower", () => {
    const say = (id: string, minute: number, data: Partial<TriageItem> = {}) =>
      item(`chat/${id}`, data.ask === undefined ? ["direct"] : ["direct", "question"], {
        thread: "chat/sam",
        at: later(minute).toISOString(),
        ...data,
      });
    const read = (items: TriageItem[], marks: TriageMark[] = []) =>
      rankTriage(joinSources(foldThreads(items, { now })), { now, zone, marks })[0];
    const lunch = say("1", 0, { ask: "Lunch?" });
    const low = [mark(lunch, "noise")];
    expect(read([lunch, say("2", 1)], low)?.priority).toBe("noise");
    expect(read([lunch, say("2", 1, { ask: "The keys?" })], low)?.priority).toBe("needs_reply");

    const down = say("3", 0);
    const high = [mark(down, "blocking_someone")];
    expect(read([down, say("4", 1)], high)?.priority).toBe("blocking_someone");
    expect(read([down, say("4", 1, { ask: "The keys?" })], high)?.priority).toBe(
      "blocking_someone",
    );
    const mine = say("5", 2, { from_me: true });
    expect(read([down, mine, say("6", 3)], high)?.priority).toBe("fyi");
  });
});

describe("what marks teach", () => {
  const asked = (id: string, sender: string) => item(id, ["question"], from(sender));

  it("moves the same sender and the same signals a few points, with a reason each", () => {
    const low = mark(asked("chat/1", "U1"), "noise");
    const next = rank(asked("chat/2", "U1"), [low]);
    expect(next).toMatchObject({ priority: "can_wait", score: 15 });
    expect(learned(next)).toEqual([
      { code: "marked_signal", points: -1, signal: "question" },
      { code: "marked_sender", points: -4 },
    ]);
    expect(learned(rank(asked("chat/3", "U2"), [low]))).toEqual([
      { code: "marked_signal", points: -1, signal: "question" },
    ]);
    const high = mark(asked("chat/1", "U1"), "needs_reply");
    expect(rank(asked("chat/2", "U1"), [high]).score).toBe(25);
    // Marks both ways cancel out.
    const other = mark(asked("chat/4", "U1"), "noise");
    expect(learned(rank(asked("chat/2", "U1"), [high, other]))).toEqual([]);
  });

  it("knows a sender by the id at one connector, never by the name", () => {
    const low = [mark(item("chat/1", [], from("U1")), "noise")];
    expect(learned(rank(item("chat/2", [], from("u1")), low))).toHaveLength(1);
    expect(learned(rank(item("mail/2", [], from("U1")), low))).toEqual([]);
    const nameless = item("chat/3", [], { sender: { name: "Sam" } });
    expect(learned(rank(nameless, [mark(nameless, "noise"), ...low]))).toEqual([]);
  });

  it("blames what had put it there: the joined item, when it was that", () => {
    const work = item("work/1", ["assigned"], from("ana"));
    const both = {
      ...work,
      also: [asked("chat/1", "U1")].map((i) => ({
        ...i,
        signals: ["direct", "question"] as const,
      })),
    };
    expect(mark(both, "can_wait")).toMatchObject({
      thread: "work/1-thread",
      sender: "chat/u1",
      signals: ["direct", "question"],
    });
    expect(mark(work, "noise")).toMatchObject({ sender: "work/ana", signals: ["assigned"] });
  });

  it("is bounded, however many marks there are", () => {
    const marks = Array.from({ length: 40 }, (_, n) =>
      mark(item(`chat/${n}`, ["review_asked"], from("U1")), "noise"),
    );
    const got = rank(item("chat/x", ["review_asked"], from("U1")), marks);
    expect(got).toMatchObject({ priority: "blocking_someone", score: 40 - 12 - 5 });
  });

  it("only the newest teach, but an old one still holds its own item", () => {
    const old = asked("chat/old", "U1");
    const marks = [mark(old, "noise")];
    for (let n = 0; n < MAX_LEARNED_MARKS; n++) {
      marks.push(mark(item(`mail/${n}`, []), "noise", later(n + 1)));
    }
    expect(learned(rank(asked("chat/new", "U1"), marks))).toEqual([]);
    expect(rank(old, marks)).toMatchObject({ priority: "noise", score: 20 });
  });
});

describe("ranking with any marks", () => {
  const signals = fc.uniqueArray(fc.constantFrom(...TRIAGE_SIGNALS));
  const place = fc.constantFrom(...TRIAGE_PRIORITIES);
  const sender = fc.constantFrom("U1", "U2");
  const markArb: fc.Arbitrary<TriageMark> = fc.record({
    thread: fc.nat({ max: 30 }).map((n) => `chat/${n}-thread`),
    item: fc.constant("chat/gone"),
    priority: place,
    was: place,
    sender: sender.map((s) => `chat/${s.toLowerCase()}`),
    signals,
    at: fc.nat({ max: 1000 }).map((n) => later(n).toISOString()),
  });
  const marksArb = fc.array(markArb, { maxLength: 40 });
  const itemArb = fc
    .record({ signals, sender, due: fc.option(fc.integer({ min: 0, max: 20 })) })
    .map((i) =>
      item("chat/x", i.signals, {
        ...from(i.sender),
        ...(i.due === null ? {} : { deadline: later(i.due * 1440).toISOString() }),
      }),
    );

  it("marks on others change no priority, and points only within bounds", () => {
    fc.assert(
      fc.property(itemArb, marksArb, (one, marks) => {
        const plain = rank(one);
        const got = rank(one, marks);
        expect(got.priority).toBe(plain.priority);
        const most = 3 * FEEDBACK_WEIGHTS.marked_sender + 5 * one.signals.length;
        expect(Math.abs(got.score - plain.score)).toBeLessThanOrEqual(most);
        expect(got.reasons.reduce((sum, r) => sum + r.points, 0)).toBe(got.score);
        expect(rank(one, marks.toReversed())).toEqual(got);
      }),
    );
  });

  it("still no signal but `bulk` moves an item down", () => {
    const urgent = TRIAGE_SIGNALS.filter((s) => s !== "bulk");
    fc.assert(
      fc.property(itemArb, marksArb, fc.constantFrom(...urgent), (one, marks, signal) => {
        const less = rank(one, marks);
        const more = rank({ ...one, signals: [...new Set([...one.signals, signal])] }, marks);
        const [a, b] = [more, less].map((i) => TRIAGE_PRIORITIES.indexOf(i.priority));
        expect(a).toBeLessThanOrEqual(b as number);
        if (a === b) expect(more.score).toBeGreaterThanOrEqual(less.score);
      }),
      { numRuns: 500 },
    );
  });
});
