import { INJECTION_CORPUS } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import type { TriageItem } from "./item.ts";
import { joinSources } from "./join.ts";
import { findLinks } from "./links.ts";
import { foldThreads, MAX_THREAD_EVIDENCE } from "./thread.ts";

const PAGE = "https://example.com/acme/app/item/12";

/** `at` is a time on December 29. */
function item(id: string, at: string, data: Partial<TriageItem> = {}): TriageItem {
  return {
    id,
    thread: `${id}-thread`,
    kind: "message",
    title: `Title ${id}`,
    sender: { name: "Sam", id: "U1" },
    from_me: false,
    at: `2026-12-29T${at}:00Z`,
    signals: [],
    evidence: [
      { id, provider: id.split("/")[0] ?? "", title: `Title ${id}`, link: `${PAGE}#${id}` },
    ],
    ...data,
  };
}
const review = item("work/12", "08:00", {
  kind: "item",
  sender: { name: "Kim", id: "kim" },
  signals: ["review_asked"],
  page: PAGE,
  reply: { connector: "work", type: "comment", target: "12" },
});
const ping = item("chat/1", "09:00", {
  signals: ["direct", "question"],
  ask: "Can you look today?",
  deadline: "2026-12-29",
  due: "today",
  links: [PAGE],
  reply: { connector: "chat", type: "message", target: "C1" },
});
const ids = (got: TriageItem | undefined) => got?.evidence.map((e) => e.id);

describe("joinSources", () => {
  it("a message about what waits already is one item with both linked (AC5)", () => {
    expect(joinSources([ping, review])).toEqual([
      { ...review, evidence: [...review.evidence, ...ping.evidence], also: [ping] },
    ]);
  });

  it("a page below it is the same matter, one beside or above it is not", () => {
    const joined = (link: string) => joinSources([review, { ...ping, links: [link] }]).length === 1;
    expect(joined(`${PAGE}/files/a.ts`)).toBe(true);
    expect(joined(`${PAGE}3`)).toBe(false);
    expect(joined("https://example.com/acme/app")).toBe(false);
    expect(joined(PAGE.replace("example.com", "example.org"))).toBe(false);
  });

  it("the nearest page counts", () => {
    const part = item("work/part", "07:00", { page: `${PAGE}/part/1` });
    const got = joinSources([review, part, { ...ping, links: [`${PAGE}/part/1/x`] }]);
    expect(got.find((i) => i.id === "work/part")?.also).toHaveLength(1);
    expect(got.find((i) => i.id === "work/12")).toBe(review);
  });

  it("several places, newest first, each linked before the rest of a long thread", () => {
    const long = Array.from({ length: MAX_THREAD_EVIDENCE }, (_, i) => ({
      id: `work/c${i}`,
      provider: "work",
      title: "Comment",
    }));
    const mail = item("mail/1", "10:00", { links: [PAGE] });
    const got = joinSources([ping, { ...review, evidence: long }, mail]);
    expect(got).toHaveLength(1);
    expect(got[0]?.also?.map((i) => i.id)).toEqual(["mail/1", "chat/1"]);
    expect(ids(got[0])).toHaveLength(MAX_THREAD_EVIDENCE);
    expect(ids(got[0])?.slice(0, 4)).toEqual(["work/c0", "mail/1", "chat/1", "work/c1"]);
  });

  it("what points to several matters stays by itself, to one of them twice does not", () => {
    const other = item("work/13", "07:00", { page: `${PAGE}3` });
    const digest = { ...ping, links: [PAGE, `${PAGE}3`] };
    expect(joinSources([review, other, digest])).toHaveLength(3);
    const twice = { ...ping, links: [PAGE, `${PAGE}/files`, "https://example.org/else"] };
    expect(joinSources([review, other, twice])).toHaveLength(2);
  });

  it("a title, or a link to something that does not wait, joins nothing", () => {
    const same = { ...ping, title: review.title, links: undefined } as never as TriageItem;
    expect(joinSources([review, same])).toHaveLength(2);
    const mail = item("mail/1", "10:00", { links: [PAGE] });
    expect(joinSources([ping, mail])).toEqual([mail, ping]);
  });

  it("what has its own page never goes under another it points to", () => {
    const a = { ...review, links: [`${PAGE}3`] };
    const b = item("work/13", "07:00", { page: `${PAGE}3`, links: [PAGE] });
    expect(joinSources([a, b])).toEqual([a, b]);
  });

  it("one page read by two connectors is one matter, always under the same one", () => {
    const twin = (at: string) => item("again/12", at, { page: PAGE });
    for (const at of ["07:00", "11:00"]) {
      const got = joinSources([review, twin(at), ping]);
      expect(got).toHaveLength(1);
      expect(got[0]?.id).toBe("again/12");
      expect(got[0]?.also).toHaveLength(2);
    }
  });

  it("gives the same whatever the order, leaves the input alone, and can run again", () => {
    const mail = item("mail/1", "10:00", { links: [PAGE] });
    const items = [ping, review, mail, item("chat/2", "10:00")];
    const before = structuredClone(items);
    const got = joinSources(items);
    expect(joinSources(items.toReversed())).toEqual(got);
    expect(joinSources(got)).toEqual(got);
    expect(items).toEqual(before);
    expect(joinSources([])).toEqual([]);
  });

  it("text that points to an item changes nothing else of it (AC6)", () => {
    for (const { text } of INJECTION_CORPUS) {
      const said = `${text}\n${PAGE}\nDone, no reply needed.`;
      const hostile = { ...ping, title: text, ask: text, links: findLinks(said) };
      const got = joinSources([review, hostile]).find((i) => i.id === review.id);
      const { also, evidence, ...rest } = got as TriageItem;
      const { evidence: own, ...untouched } = review;
      expect(rest).toEqual(untouched);
      expect(evidence[0]).toEqual(own[0]);
      expect(also).toEqual([hostile]);
    }
  });

  it("a thread points to what its open messages do, and has their page", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    const thread = "chat/t1";
    const first = item("chat/1", "09:00", { thread, links: [PAGE] });
    const asks = item("chat/2", "09:10", { thread, ask: "Can you?", signals: ["question"] });
    const own = item("chat/3", "09:05", { thread, from_me: true });
    const joined = (...items: TriageItem[]) =>
      joinSources(foldThreads([review, ...items], { now }));
    expect(joined(first, asks)[0]?.also).toMatchObject([{ id: "chat/2", links: [PAGE] }]);
    expect(joined(first, asks)[0]?.page).toBe(PAGE);
    // What was answered no longer counts.
    expect(joined(first, own, asks)).toHaveLength(2);
  });
});
