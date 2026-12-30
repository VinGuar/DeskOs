import { describe, expect, it } from "vitest";
import type { TriageItem } from "./item.ts";
import { foldThreads, MAX_THREAD_EVIDENCE } from "./thread.ts";

const NOW = new Date("2026-12-30T12:00:00Z");
const fold = (...items: TriageItem[]) => foldThreads(items, { now: NOW });

/** `at` is a time on December 29, or undefined for none. */
function item(id: string, at: string | undefined, data: Partial<TriageItem> = {}): TriageItem {
  return {
    id: `chat/${id}`,
    thread: "chat/t1",
    kind: "message",
    title: `Title ${id}`,
    sender: { name: "Sam", id: "U1" },
    from_me: false,
    ...(at === undefined ? {} : { at: `2026-12-29T${at}:00Z` }),
    signals: [],
    evidence: [{ id: `chat/${id}`, provider: "Chat", title: `Title ${id}` }],
    ...data,
  };
}
const own = (id: string, at?: string) =>
  item(id, at, { from_me: true, sender: undefined } as never);
const ids = (got: TriageItem | undefined) => got?.evidence.map((e) => e.id);

describe("foldThreads", () => {
  it("one item per thread, shown as the newest that asks something", () => {
    const reply = { connector: "chat", type: "message", target: "t1" };
    const got = fold(
      item("1", "09:00", { signals: ["names_me"] }),
      item("2", "09:10", { signals: ["direct", "question"], ask: "Can you look?", reply }),
      item("3", "09:20"),
      item("other", "08:00", { thread: "chat/t2" }),
    );
    expect(got).toEqual([
      {
        ...item("2", "09:20"),
        ask: "Can you look?",
        signals: ["direct", "names_me", "question"],
        reply,
        evidence: ["2", "3", "1"].map((n) => item(n, "09:00").evidence[0]),
      },
      item("other", "08:00", { thread: "chat/t2" }),
    ]);
  });

  it("without a question the newest with a signal, else the newest", () => {
    const quiet = [item("1", "09:00"), item("2", "09:10")];
    expect(fold(...quiet)[0]?.id).toBe("chat/2");
    expect(fold(item("0", "08:00", { signals: ["direct"] }), ...quiet)[0]?.id).toBe("chat/0");
  });

  it("the owner's own message answers what came before it, not what came after", () => {
    const asked = item("1", "09:00", { signals: ["question"], ask: "Ready?" });
    expect(fold(asked, own("2", "09:10"))).toEqual([]);
    expect(fold(asked, own("2", "08:50"))[0]?.ask).toBe("Ready?");
    const [after] = fold(asked, own("2", "09:10"), item("3", "09:20"));
    expect(after).toEqual(item("3", "09:20"));
    // In another thread it answers nothing.
    expect(fold(asked, { ...own("2", "09:10"), thread: "chat/t2" })).toHaveLength(1);
    expect(fold(own("2", "09:10"))).toEqual([]);
  });

  it("compares moments, not their spelling", () => {
    const asked = item("1", undefined, { at: "2026-12-29T09:00:00+02:00" });
    expect(fold(asked, own("2", "08:00"))).toEqual([]);
  });

  it("what cannot be ordered stays open", () => {
    expect(fold(item("1", undefined), own("2", "09:10"))).toHaveLength(1);
    expect(fold(item("1", "09:00"), own("2"))).toHaveLength(1);
    expect(fold(item("1", "09:10"), own("2", "09:10"))).toHaveLength(1);
  });

  it.each(["review_asked", "assigned", "changes_asked", "unresolved"] as const)(
    "%s outlasts the owner's own message",
    (state) => {
      const got = fold(
        item("1", "09:00", { signals: [state] }),
        item("2", "09:05", { signals: ["question"], ask: "Ready?" }),
        own("3", "09:10"),
      );
      expect(got).toEqual([item("1", "09:00", { signals: [state] })]);
    },
  );

  it("a person's later date replaces their earlier one; of several people's the earliest counts", () => {
    const wednesday = { deadline: "2026-12-30", due: "by Wednesday" };
    const friday = { deadline: "2027-01-01T22:00:00.000Z", due: "by Friday 5pm" };
    const first = item("1", "09:00", wednesday);
    expect(fold(first, item("2", "09:10", friday))[0]).toMatchObject(friday);
    const ana = item("2", "09:10", { ...friday, sender: { name: "Ana", id: "U2" } });
    expect(fold(first, ana, item("3", "09:20"))[0]).toMatchObject(wednesday);
    // A message that names no date takes none back, and answered ones do not count.
    expect(fold(first, item("2", "09:10"))[0]).toMatchObject(wednesday);
    expect(fold(first, own("2", "09:05"), item("3", "09:10"))[0]).not.toHaveProperty("deadline");
  });

  it("a series is its next date; what has begun asks nothing", () => {
    const date = (id: string, deadline: string) =>
      item(id, undefined, { at: deadline, kind: "event", signals: ["invitation"], deadline });
    const got = fold(
      date("far", "2027-01-11T10:00:00Z"),
      date("past", "2026-12-28T10:00:00Z"),
      date("next", "2027-01-04T10:00:00Z"),
    );
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      id: "chat/next",
      at: "2027-01-04T10:00:00Z",
      deadline: "2027-01-04T10:00:00Z",
    });
    expect(ids(got[0])).toEqual(["chat/next", "chat/far"]);
    expect(fold(date("past", "2026-12-30T12:00:00Z"))).toEqual([]);
  });

  it("an invitation for a whole day stands until that day is over everywhere", () => {
    const day = item("1", undefined, { signals: ["invitation"], deadline: "2026-12-30" });
    const at = (now: string) => foldThreads([day], { now: new Date(now) });
    expect(at("2026-12-31T11:59:00Z")).toHaveLength(1);
    expect(at("2026-12-31T12:00:00Z")).toEqual([]);
    const undated = item("1", undefined, { signals: ["invitation"] });
    expect(fold(undated, own("2", "09:00"))).toEqual([undated]);
  });

  it("a deadline that has passed stays, unlike an invitation", () => {
    expect(fold(item("1", "09:00", { deadline: "2026-12-01" }))[0]?.deadline).toBe("2026-12-01");
  });

  it("a mailing somebody answered by hand is no longer one", () => {
    const mailing = item("1", "09:00", { signals: ["bulk"] });
    expect(fold(mailing, item("2", "09:10", { signals: ["bulk"] }))[0]?.signals).toEqual(["bulk"]);
    expect(fold(mailing, item("2", "09:10"))[0]?.signals).toEqual([]);
  });

  it("keeps the evidence short, the item shown first", () => {
    const long = Array.from({ length: 30 }, (_, i) => item(`m${i}`, `09:${10 + i}`));
    const [got] = fold(item("ask", "09:00", { ask: "Ready?", signals: ["question"] }), ...long);
    expect(got?.evidence).toHaveLength(MAX_THREAD_EVIDENCE);
    expect(ids(got)?.slice(0, 2)).toEqual(["chat/ask", "chat/m29"]);
  });

  it("gives the same whatever the order of the input, and leaves the input alone", () => {
    const items = [
      item("1", "09:00", { signals: ["question"], ask: "One?" }),
      item("2", "09:00", { signals: ["question"], ask: "Two?" }),
      item("3", undefined),
      item("4", "09:00", { thread: "chat/t2" }),
      item("5", undefined, { thread: "chat/t3" }),
    ];
    const before = structuredClone(items);
    const got = fold(...items);
    expect(fold(...items.toReversed())).toEqual(got);
    expect(got.map((i) => i.id)).toEqual(["chat/1", "chat/4", "chat/5"]);
    expect(items).toEqual(before);
    // What is folded already stays as it is.
    expect(fold(...got)).toEqual(got);
  });
});
