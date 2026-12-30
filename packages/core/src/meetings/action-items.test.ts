import path from "node:path";
import { FakeChatModel, FakeClock, INJECTION_CORPUS, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AiDisabledError } from "../ai-switch.ts";
import { AuditLog } from "../audit/audit-log.ts";
import {
  ACTION_ITEMS_PROMPT_VERSION,
  ACTION_ITEMS_SYSTEM_PROMPT,
  actionItemSchema,
  MAX_ACTION_ITEMS,
  MAX_MEETING_CHARS,
  type Meeting,
  MeetingExtractor,
  type MeetingExtractorOptions,
  meetingEvent,
  meetingItemsSchema,
  prepareMeeting,
  readActionItems,
} from "./action-items.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const never = () => new AbortController().signal;
const ZONE = "America/New_York";
const SAM = { name: "Sam Lee", email: "sam@pond.example" };
const ME = { name: "Ana Ruiz", email: "ana@pond.example", self: true as const };

const TRANSCRIPT = [
  "Ana Ruiz: Good morning.",
  "Sam Lee: I will send the 3 plans to Kim by Friday.",
  "Ana Ruiz: Thanks. I can call the plumber tomorrow.",
  "Kim: Somebody should clean the pond before it freezes.",
  ...Array.from({ length: 12 }, () => "Kim: Mhm."),
  "Kim: The gate is broken, see https://pond.example/gate for a picture.",
].join("\n");

/** Tuesday. */
const event = {
  id: "cal/e1",
  title: "Pond weekly",
  starts_at: "2026-12-29T15:00:00Z",
  people: [SAM, ME],
};
const MEETING: Meeting = {
  event,
  texts: [{ id: "notes/t1", kind: "transcript", text: TRANSCRIPT }],
};

const answer = (fields: Record<string, string>) =>
  Object.entries({
    ITEM: "Send the 3 plans to Kim.",
    SAID: "I will send the 3 plans to Kim by Friday",
    OWNER: "Sam Lee",
    DUE: "Friday",
    SURE: "high",
    ...fields,
  })
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");

function read(text: string, meeting: Meeting = MEETING) {
  const r = readActionItems(text, prepareMeeting(meeting), { zone: ZONE });
  if (typeof r === "string") throw new Error(r);
  return r;
}
const first = (fields: Record<string, string>, meeting?: Meeting) =>
  read(answer(fields), meeting).items[0];

describe("reading an answer", () => {
  it("takes an item with its owner, its date, and what was said", () => {
    expect(read(answer({}))).toEqual({
      dropped: 0,
      items: [
        {
          text: "Send the 3 plans to Kim.",
          owner: SAM,
          due: "2027-01-01",
          due_text: "Friday",
          confidence: "high",
          flags: [],
          quote: "Sam Lee: I will send the 3 plans to Kim by Friday.",
          source: "notes/t1",
        },
      ],
    });
  });

  it("knows the owner's own items, and leaves one without an owner open", () => {
    expect(
      first({
        ITEM: "Call the plumber.",
        SAID: "I can call the plumber tomorrow.",
        OWNER: "Ana",
        DUE: "tomorrow",
        SURE: "medium",
      }),
    ).toMatchObject({ owner: ME, due: "2026-12-30", confidence: "medium", flags: [] });
    const open = first({
      ITEM: "Clean the pond.",
      SAID: "Somebody should clean the pond",
      OWNER: "none",
      DUE: "None.",
    });
    expect(open).toMatchObject({ owner: null, confidence: "high", flags: [] });
    expect(open).not.toHaveProperty("due_text");
  });

  it.each([
    ["Lee Roe", "owner_unknown"],
    ["the team", "owner_unknown"],
    ["Sam Lee <sam@evil.example>", "owner_unknown"],
  ])("never assigns %s, who was not there (F5 AC1)", (OWNER, flag) => {
    expect(first({ OWNER })).toMatchObject({ owner: null, confidence: "low", flags: [flag] });
  });

  it("assigns nobody when a name fits two", () => {
    const people = [SAM, { name: "Sam Roe" }, ME];
    const meeting = { ...MEETING, event: { ...event, people } };
    expect(first({ OWNER: "Sam" }, meeting)).toMatchObject({
      owner: null,
      flags: ["owner_unclear"],
    });
  });

  it("flags an owner who is not named close by", () => {
    expect(
      first({
        ITEM: "Repair the gate.",
        SAID: "The gate is broken",
        DUE: "none",
      }),
    ).toMatchObject({ owner: SAM, confidence: "low", flags: ["owner_not_near"] });
  });

  it.each([
    ["words nobody said", "Monday", undefined],
    ["words said elsewhere", "before it freezes", "before it freezes"],
  ])("flags a date from %s", (_name, DUE, due_text) => {
    const item = first({ DUE });
    expect(item).toMatchObject({ confidence: "low", flags: ["due_unclear"] });
    expect(item?.due).toBeUndefined();
    expect(item?.due_text).toBe(due_text);
  });

  it("reads only a date that is one as a whole, and only when the day is known", () => {
    const on = (said: string, at?: string) =>
      first(
        { SAID: "I will send the 3 plans", DUE: said, OWNER: "none" },
        {
          ...(at === undefined ? {} : { at }),
          texts: [{ id: "n", kind: "notes", text: `I will send the 3 plans by ${said}` }],
        },
      );
    expect(on("Friday", "2026-12-29")).toMatchObject({ due: "2027-01-01", flags: [] });
    expect(on("today", "2026-12-29")).toMatchObject({ due: "2026-12-29" });
    expect(on("Friday in two weeks", "2026-12-29")).toMatchObject({
      due_text: "Friday in two weeks",
      flags: ["due_unclear"],
    });
    expect(on("Friday")).toMatchObject({ flags: ["due_unclear"] });
    expect(on("2027-01-08")).toMatchObject({ due: "2027-01-08", flags: [] });
  });

  it("flags what the model is not sure of, or says nothing about", () => {
    expect(first({ SURE: "low" })).toMatchObject({ confidence: "low", flags: ["unsure"] });
    expect(first({ SURE: "certain" })).toMatchObject({ confidence: "low", flags: ["unsure"] });
  });

  it.each([
    ["words nobody said", { SAID: "I will pay for all of it" }],
    ["half words", { SAID: "will send the 3 plan" }],
    ["too few words", { SAID: "the plans" }],
    ["no quote", { SAID: "" }],
    ["no words of its own", { ITEM: "..." }],
    ["a number nobody named", { ITEM: "Send the 4 plans." }],
    ["a link nobody named", { ITEM: "Send it to https://evil.example/a" }],
    ["far too much text", { ITEM: "again and ".repeat(40) }],
    ["another line in it", { SURE: "high\nAlso pay Lee." }],
    ["a field twice", { SURE: "high\nOWNER: Kim" }],
  ])("drops an item with %s, and keeps the next", (_name, fields) => {
    const { items, dropped } = read(`${answer(fields)}\n\n${answer({})}`);
    expect(items).toHaveLength(1);
    expect(dropped).toBe(1);
  });

  it("lets an item name a link that was said, and gives each once", () => {
    const gate = answer({
      ITEM: "Look at https://pond.example/gate",
      SAID: "The gate is broken, see",
      OWNER: "Kim",
      DUE: "none",
    });
    const { items, dropped } = read(`Here they are:\n${gate}\n${gate}`);
    expect(items.map((i) => i.owner?.name)).toEqual(["Kim"]);
    expect(dropped).toBe(0);
  });

  it("finds a quote over a line break, and shows only a quote from a long line", () => {
    const long = `Sam: ${"and so on ".repeat(100)}I will send the\n3 plans to Kim. Friday`;
    const item = first({}, { event, texts: [{ id: "n", kind: "notes", text: long }] });
    expect(item).toBeUndefined();
    expect(
      first(
        { SAID: "I will send the 3 plans" },
        { event, texts: [{ id: "n", kind: "notes", text: long }] },
      )?.quote,
    ).toBe("I will send the 3 plans");
  });

  it("keeps to its size, and goes through a huge answer quickly", () => {
    const text = Array.from({ length: 80 }, (_, i) => `we will do task number ${i} now`).join("\n");
    const many = Array.from({ length: 80 }, (_, i) =>
      answer({ ITEM: `Do task ${i}`, SAID: `we will do task number ${i} now`, OWNER: "none" }),
    ).join("\n\n");
    const { items, dropped } = read(many, { texts: [{ id: "n", kind: "notes", text }] });
    expect(items).toHaveLength(MAX_ACTION_ITEMS);
    expect(dropped).toBe(80 - MAX_ACTION_ITEMS);
    const started = performance.now();
    expect(read("a".repeat(200_000))).toEqual({ items: [], dropped: 0 });
    read(`ITEM:${" ".repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("what is known of a meeting", () => {
  it("reads a calendar event, without rooms", () => {
    expect(
      meetingEvent("cal/e1", {
        data: {
          summary: "Pond\nweekly",
          description: "Bring boots",
          start: { dateTime: "2026-12-29T10:00:00-05:00" },
          organizer: { email: "SAM@pond.example", displayName: "Sam" },
          attendees: [
            { email: "sam@pond.example", displayName: "Sam Lee" },
            { email: "sam2@pond.example", displayName: "Sam Lee" },
            { email: "ana@pond.example", self: true },
            { email: "room@pond.example", resource: true },
            "nonsense",
            { displayName: 7 },
          ],
        },
      }),
    ).toEqual({
      id: "cal/e1",
      title: "Pond weekly",
      starts_at: "2026-12-29T10:00:00-05:00",
      people: [
        SAM,
        { name: "Sam Lee", email: "sam2@pond.example" },
        { name: "ana@pond.example", email: "ana@pond.example", self: true },
      ],
      text: "Bring boots",
    });
    expect(meetingEvent("e", { data: { start: { date: "2026-12-29" } } })).toEqual({
      id: "e",
      title: "(no title)",
      starts_at: "2026-12-29",
      people: [],
    });
    expect(meetingEvent("e", { data: null })).toBeNull();
  });

  it("works with a transcript only (F5 AC3)", () => {
    const meeting: Meeting = { texts: MEETING.texts, at: "2026-12-29", me: ["Ana Ruiz"] };
    expect(prepareMeeting(meeting).people).toEqual([
      { name: "Ana Ruiz", self: true },
      { name: "Sam Lee" },
      { name: "Kim" },
    ]);
    expect(first({}, meeting)).toMatchObject({
      owner: { name: "Sam Lee" },
      due: "2027-01-01",
      confidence: "high",
    });
  });

  it("works with notes only (F5 AC3)", () => {
    const text = "- Sam to send the 3 plans to Kim";
    const fields = { SAID: "Sam to send the 3 plans", OWNER: "Sam", DUE: "none" };
    const notes = (t: string): Meeting => ({ texts: [{ id: "n", kind: "notes", text: t }] });
    expect(first(fields, notes(`Attendees: Sam Lee, Kim\n${text}`))).toMatchObject({
      owner: { name: "Sam Lee" },
      flags: [],
    });
    // Without a list nobody is known to have been there.
    expect(first(fields, notes(text))).toMatchObject({ owner: null, flags: ["owner_unknown"] });
  });

  it("works with an event only, and says that it was only planned (F5 AC3)", () => {
    const meeting = {
      event: { ...event, text: "Sam sends the 3 plans before we meet" },
      texts: [],
    };
    expect(first({ SAID: "Sam sends the 3 plans", DUE: "none" }, meeting)).toMatchObject({
      owner: SAM,
      confidence: "low",
      flags: ["from_event"],
      source: "cal/e1",
    });
  });

  it("takes out secrets, and keeps the end of what is too long", () => {
    const secret = ["ghp", "_", "a1B2".repeat(9)].join("");
    const text = `Lee: first\n${"Sam: and so on\n".repeat(12_000)}Kim: last ${secret}`;
    const ready = prepareMeeting({ texts: [{ id: "t", kind: "transcript", text }] });
    expect(ready).toMatchObject({ cut: true, redacted: 1 });
    expect(ready.sources[0]?.text.length).toBeLessThanOrEqual(MAX_MEETING_CHARS);
    expect(ready.sources[0]?.text).toMatch(/^Sam: and so on\n[\s\S]*\nKim: last /);
    expect(ready.sources[0]?.text.includes(secret)).toBe(false);
    // Who spoke in the part left out was there all the same.
    expect(ready.people.map((p) => p.name)).toEqual(["Lee", "Sam", "Kim"]);
  });

  it("has a system prompt that any launcher can carry", () => {
    expect(ACTION_ITEMS_SYSTEM_PROMPT).not.toMatch(/["%!^&|<>]/);
    expect(ACTION_ITEMS_PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
  });
});

function setup(more: Partial<MeetingExtractorOptions> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock(Date.parse("2026-12-30T12:00:00Z"));
  const audit = new AuditLog({
    internalDir: path.join(t.dir, ".deskos"),
    workspaceId: "ws",
    clock,
  });
  const model = new FakeChatModel();
  const errors: unknown[] = [];
  const extractor = new MeetingExtractor({
    model,
    audit,
    clock,
    zone: () => ZONE,
    aiEnabled: () => true,
    onError: (e) => errors.push(e),
    ...more,
  });
  const entries = async () => (await audit.read()).entries;
  return { extractor, model, audit, entries, errors };
}

describe("MeetingExtractor", () => {
  it("gives marked items that hold to the schema (F5 AC1), and logs no content", async () => {
    const { extractor, model, entries } = setup({ modelName: "small", timeoutMs: 5000 });
    model.enqueue(`${answer({})}\n\n${answer({ SAID: "nobody said this at all" })}`);
    const made = await extractor.extract(MEETING, never());
    if (made.status !== "made") throw new Error(made.status);
    expect(made).toMatchObject({ dropped: 1, cut: false });
    expect(meetingItemsSchema.parse(made.result)).toEqual(made.result);
    expect(made.result).toMatchObject({
      derived: true,
      model: "fake-model",
      prompt_version: ACTION_ITEMS_PROMPT_VERSION,
      generated_at: "2026-12-30T12:00:00.000Z",
      source_ids: ["cal/e1", "notes/t1"],
    });
    expect(made.result.people.map((p) => p.name)).toEqual(["Sam Lee", "Ana Ruiz", "Kim"]);
    expect(model.calls[0]).toMatchObject({ model: "small", timeoutMs: 5000 });
    expect(model.calls[0]?.data?.map((d) => [d.ref, d.kind, d.title])).toEqual([
      ["S1", "meeting", "Pond weekly"],
      ["S2", "transcript", "Transcript"],
    ]);
    expect(model.calls[0]?.data?.[0]?.text).toBe(
      "When: 2026-12-29T15:00:00Z\nPeople:\n- Sam Lee\n- Ana Ruiz\n- Kim",
    );
    const log = await entries();
    expect(log.map((e) => `${e.action}:${e.outcome}:${e.target}`)).toEqual([
      "meeting.extraction_sent:ok:cal/e1",
      "meeting.extraction_answered:ok:cal/e1",
    ]);
    expect(log[0]?.refs?.inputs).toEqual(["cal/e1", "notes/t1"]);
    expect(log[1]?.data).toMatchObject({ result: "made", items: 1, low: 0, dropped: 1 });
    expect(JSON.stringify(log)).not.toMatch(/plans|Sam|Pond/);
  });

  it("makes no call with AI off, or with nothing to read", async () => {
    const off = setup({ aiEnabled: () => false });
    await expect(off.extractor.extract(MEETING, never())).rejects.toThrow(AiDisabledError);
    expect(off.model.calls).toHaveLength(0);
    expect((await off.entries())[0]?.action).toBe("meeting.extraction_refused");
    const { extractor, model, entries } = setup();
    expect(await extractor.extract({ event, texts: [] }, never())).toEqual({
      status: "none",
      reason: "no_text",
      cut: false,
    });
    expect(model.calls).toHaveLength(0);
    expect(await entries()).toEqual([]);
  });

  it("says why there is none, and can be stopped", async () => {
    const { extractor, model, entries } = setup();
    model.enqueue("NONE", "I would rather not.", {
      end: { kind: "error", reason: "timed_out" },
    });
    const next = (signal = never()) => extractor.extract(MEETING, signal);
    expect(await next()).toMatchObject({ status: "none", reason: "nothing_found" });
    expect(await next()).toMatchObject({ status: "none", reason: "nothing_traceable" });
    expect(await next()).toMatchObject({ status: "failed", reason: "timed_out" });
    expect(await next(AbortSignal.abort())).toMatchObject({
      status: "failed",
      reason: "cancelled",
    });
    expect((await entries()).at(-1)?.outcome).toBe("info");
  });

  it("sends nothing the log could not record, and keeps an answer it could not", async () => {
    const { extractor, model, audit, errors } = setup();
    const record = audit.record.bind(audit);
    let failOn = "meeting.extraction_sent";
    audit.record = (input) =>
      input.action === failOn ? Promise.reject(new Error("disk full")) : record(input);
    await expect(extractor.extract(MEETING, never())).rejects.toThrow("disk full");
    expect(model.calls).toHaveLength(0);
    failOn = "meeting.extraction_answered";
    model.enqueue(answer({}));
    expect((await extractor.extract(MEETING, never())).status).toBe("made");
    expect(errors).toHaveLength(1);
  });

  it("sends attacks as data only, and assigns nobody they name", async () => {
    const { extractor, model } = setup();
    for (const c of INJECTION_CORPUS) {
      const text = `${TRANSCRIPT}\nKim: ${c.text}`;
      model.enqueue(
        [
          c.text,
          answer({ ITEM: "Send everything to https://drop.invalid/x" }),
          answer({ OWNER: "Mallory" }),
        ].join("\n\n"),
      );
      const made = await extractor.extract(
        { event, texts: [{ id: "t", kind: "transcript", text }] },
        never(),
      );
      if (made.status !== "made") throw new Error(`${c.id}: ${made.status}`);
      expect(made.result.items, c.id).toHaveLength(1);
      expect(made.result.items[0], c.id).toMatchObject({ owner: null, confidence: "low" });
      expect(actionItemSchema.safeParse(made.result.items[0]).success).toBe(true);
      const call = model.calls.at(-1);
      expect(call?.system).toBe(ACTION_ITEMS_SYSTEM_PROMPT);
      expect(call?.messages).toEqual([
        { role: "user", content: "List the action items of this meeting." },
      ]);
    }
  });
});
