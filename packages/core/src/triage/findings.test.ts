import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import {
  addFindings,
  type GatheredFinding,
  gatherFindings,
  MAX_FOUND_POINTS,
  type TriageFinding,
} from "./findings.ts";
import type { TriageItem } from "./item.ts";
import { joinSources } from "./join.ts";

const PAGE = "https://host.example/octo/garden/pull/12";
const finding = (data: Partial<GatheredFinding> = {}): GatheredFinding => ({
  provider: "garden.pumps",
  connector: "code",
  source_id: "matter:12",
  page: PAGE,
  text: "The pump stands still",
  points: 15,
  ...data,
});
const item = (id: string, data: Partial<TriageItem> = {}): TriageItem => ({
  id,
  thread: `${id}-thread`,
  kind: "message",
  title: id,
  from_me: false,
  signals: [],
  evidence: [{ id, provider: "chat", title: id }],
  ...data,
});
const make = async (f: GatheredFinding) => item(`${f.connector}/${f.source_id}`);
const none = async () => null;

describe("gatherFindings", () => {
  const gather = (find: (signal: AbortSignal) => Promise<unknown>, clock = new FakeClock()) => {
    const errors: string[] = [];
    const provider = { label: "Pumps", find: find as () => Promise<TriageFinding[]> };
    const done = gatherFindings({
      providers: [{ id: "garden.pumps", provider }],
      clock,
      onError: (err) => errors.push((err as Error).message),
    });
    return { done, errors, clock };
  };

  it("puts what is said on one line, without secrets, and not too long", async () => {
    const secret = ["ghp", "a".repeat(36)].join("_");
    const { provider: _, ...given } = finding();
    const { done } = gather(async () => [
      { ...given, text: `Still\nnot ${secret}` },
      { ...given, text: "x".repeat(5000) },
    ]);
    const [first, second] = await done;
    expect(first?.text).toMatch(/^Still not /);
    expect(first?.text).not.toContain(secret);
    expect(second?.text.length).toBeLessThanOrEqual(200);
  });

  it("leaves out what is malformed and takes at most 100", async () => {
    const { provider: _, ...given } = finding();
    const bad = [
      { ...given, points: -1 },
      { ...given, text: "  " },
      { ...given, at: "soon" },
      null,
    ];
    const { done, errors } = gather(async () => [...bad, ...Array(150).fill(given)]);
    expect(await done).toHaveLength(100);
    expect(errors).toEqual(["triage signal garden.pumps gave 4 malformed findings"]);
  });

  it("does not wait for one that hangs", async () => {
    let told = false;
    const { done, errors, clock } = gather((signal) => {
      signal.addEventListener("abort", () => {
        told = true;
      });
      return new Promise(() => {});
    });
    clock.advance(5000);
    expect(await done).toEqual([]);
    expect(told).toBe(true);
    expect(errors).toEqual(["Pumps: no answer in time"]);
  });
});

describe("addFindings", () => {
  it("changes only `found` of an item about the same page", async () => {
    const waiting = item("code/review:1", { page: PAGE, signals: ["changes_asked"] });
    const other = item("chat/a");
    expect(await addFindings([waiting, other], [finding()], none)).toEqual([
      {
        ...waiting,
        found: [{ provider: "garden.pumps", text: "The pump stands still", points: 15 }],
      },
      other,
    ]);
  });

  it("knows an item without a page by its id", async () => {
    const waiting = item("code/matter:12");
    const { page: _, ...bare } = finding();
    const got = await addFindings([waiting], [bare], none);
    expect(got).toMatchObject([{ id: "code/matter:12", found: [{ points: 15 }] }]);
  });

  it("makes one new item for all that is about the same thing, and messages join it", async () => {
    const message = item("chat/a", { links: [PAGE] });
    const both = [finding({ connector: "mirror" }), finding(), finding({ text: "It leaks" })];
    const got = joinSources(await addFindings([message], both, make));
    expect(got).toMatchObject([
      { id: "code/matter:12", page: PAGE, also: [{ id: "chat/a" }], found: [{}, {}] },
    ]);
    expect(got[0]?.found?.map((f) => f.text)).toEqual(["It leaks", "The pump stands still"]);
    // The same whatever order they come in.
    expect(joinSources(await addFindings([message], both.reverse(), make))).toEqual(got);
  });

  it("bounds what they add up to", async () => {
    const many = ["a", "b", "c", "d"].map((text) => finding({ text, points: 9 }));
    const [got] = await addFindings([], many, make);
    expect(got?.found?.map((f) => f.points)).toEqual([9, 9, 2]);
    expect(MAX_FOUND_POINTS).toBe(20);
  });

  it("drops what is about nothing that is there", async () => {
    expect(await addFindings([], [finding()], none)).toEqual([]);
  });
});
