import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { contextFactSchema, workItemSchema } from "../entities/notes.ts";
import { ExtensionRegistry } from "../packs/extension-points.ts";
import {
  type ContextProvider,
  type ContextSubject,
  contextProviderPoint,
  factRef,
  gatherContext,
  MAX_FACT_CHARS,
  MAX_FACTS_PER_PROVIDER,
  type ProvidedFact,
  parseFactRef,
} from "./provider.ts";

const at = "2026-12-30T09:00:00Z";
const subject: ContextSubject = {
  id: "w1",
  title: "Plan the launch",
  status: "open",
  path: "Work/w1.md",
  body: "",
  item: workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title: "Plan the launch",
    created_at: at,
    updated_at: at,
  }),
};
const signal = new AbortController().signal;

const gives = (...facts: unknown[]): ContextProvider => ({
  label: "Test",
  collect: async () => facts as ProvidedFact[],
});
const never: ContextProvider = { label: "Slow", collect: () => new Promise(() => {}) };

describe("gathering facts", () => {
  it("names the provider on every fact, in the order of the providers", async () => {
    const clock = new FakeClock();
    const got = await gatherContext({
      providers: [
        {
          id: "core.a",
          provider: gives({
            label: "One",
            value: "first",
            source_ref: factRef("note", "a.md"),
            observed_at: at,
            occurs_at: "2026-12-31",
          }),
        },
        { id: "pack.b", provider: gives({ label: "Two", value: "second" }) },
      ],
      subject,
      signal,
      clock,
    });
    expect(got).toEqual({
      facts: [
        {
          provider: "core.a",
          label: "One",
          value: "first",
          source_ref: "note:a.md",
          observed_at: at,
          occurs_at: "2026-12-31",
        },
        { provider: "pack.b", label: "Two", value: "second" },
      ],
      failed: [],
    });
    for (const fact of got.facts) expect(contextFactSchema.safeParse(fact).success).toBe(true);
  });

  it("goes on without a provider that throws, answers nonsense, or never answers", async () => {
    const clock = new FakeClock();
    const errors: unknown[] = [];
    const run = gatherContext({
      providers: [
        {
          id: "core.throws",
          provider: {
            label: "Throws",
            collect: () => {
              throw new Error("broken");
            },
          },
        },
        {
          id: "core.nonsense",
          provider: { label: "Nonsense", collect: async () => "text" as never },
        },
        { id: "core.slow", provider: never },
        { id: "core.fine", provider: gives({ label: "Fine", value: "yes" }) },
      ],
      subject,
      signal,
      clock,
      timeoutMs: 1000,
      onError: (e) => errors.push(e),
    });
    await clock.tick(1000);
    const got = await run;
    expect(got.facts.map((f) => f.value)).toEqual(["yes"]);
    expect(got.failed).toEqual(["core.throws", "core.nonsense", "core.slow"]);
    expect(errors.map((e) => (e as Error).message).sort()).toEqual([
      "Slow: no answer in time",
      "broken",
      "context provider core.nonsense did not give a list",
    ]);
  });

  it("rejects, without blaming a provider, when it is called off", async () => {
    const controller = new AbortController();
    const errors: unknown[] = [];
    const opts = {
      providers: [{ id: "core.slow", provider: never }],
      subject,
      signal: controller.signal,
      clock: new FakeClock(),
      onError: (e: unknown) => errors.push(e),
    };
    const run = gatherContext(opts);
    controller.abort();
    await expect(run).rejects.toThrow();
    await expect(gatherContext(opts)).rejects.toThrow();
    expect(errors).toEqual([]);
  });

  it("drops malformed and empty facts, and reports the malformed ones once", async () => {
    const errors: unknown[] = [];
    const got = await gatherContext({
      providers: [
        {
          id: "core.mixed",
          provider: gives(
            { label: "Good", value: "kept" },
            { label: "No value" },
            { label: "Bad ref", value: "x", source_ref: "nowhere" },
            { label: "Bad time", value: "x", observed_at: "yesterday" },
            { label: "Empty", value: "  \n " },
            { label: "", value: "x" },
          ),
        },
      ],
      subject,
      signal,
      onError: (e) => errors.push(e),
    });
    expect(got.facts.map((f) => f.label)).toEqual(["Good"]);
    expect(got.failed).toEqual([]);
    expect(errors.map((e) => (e as Error).message)).toEqual([
      "context provider core.mixed gave 3 malformed facts",
    ]);
  });

  it("strips secrets before it cuts, and hidden characters before both", async () => {
    // Assembled here so that scanners never see one.
    const secret = ["gh", "p_", "Ab1".repeat(12)].join("");
    const split = `${secret.slice(0, 9)}${String.fromCharCode(0x200b)}${secret.slice(9)}`;
    const pad = "x".repeat(MAX_FACT_CHARS - 11);
    const got = await gatherContext({
      providers: [
        {
          id: "core.leaky",
          provider: gives(
            { label: "Whole", value: `used ${secret} here` },
            { label: "Split", value: `used ${split} here` },
            { label: `Label ${secret}`, value: "x" },
            { label: "At the cut", value: `${pad} ${secret}` },
            { label: "Step", value: "x", next: `Use\n${secret} ${"y".repeat(300)}` },
            { label: "No step", value: "x", next: " ", blocking: true, activity: "item" },
          ),
        },
      ],
      subject,
      signal,
    });
    expect(got.facts.map((f) => [f.label, f.value])).toEqual([
      ["Whole", "used [redacted] here"],
      ["Split", "used [redacted] here"],
      ["Label [redacted]", "x"],
      ["At the cut", `${pad} [redacted]`],
      ["Step", "x"],
      ["No step", "x"],
    ]);
    expect(got.facts[4]?.next).toBe(`Use [redacted] ${"y".repeat(185)}`);
    expect(got.facts[5]).toEqual({
      provider: "core.leaky",
      label: "No step",
      value: "x",
      blocking: true,
      activity: "item",
    });
  });

  it("limits how many facts one provider gives and how long they are", async () => {
    const many = Array.from({ length: 30 }, () => ({
      label: "L".repeat(200),
      value: "v".repeat(5000),
    }));
    const got = await gatherContext({
      providers: [{ id: "core.many", provider: gives(...many) }],
      subject,
      signal,
    });
    expect(got.facts).toHaveLength(MAX_FACTS_PER_PROVIDER);
    expect(got.facts[0]?.label).toHaveLength(80);
    expect(got.facts[0]?.value).toHaveLength(MAX_FACT_CHARS);
  });
});

describe("the parts around it", () => {
  it("reads a reference back, also when the id holds colons", () => {
    expect(parseFactRef(factRef("message", "chat/message:C1:1"))).toEqual({
      kind: "message",
      id: "chat/message:C1:1",
    });
    expect(parseFactRef("no reference")).toBeNull();
    expect(parseFactRef("note:")).toBeNull();
  });

  it("takes a pack's provider, and refuses what is not one", () => {
    const registry = new ExtensionRegistry();
    const add = (id: string, value: unknown) =>
      registry.add(contextProviderPoint, {
        id,
        pack_id: "p",
        feature_id: "f",
        value: value as ContextProvider,
      });
    const provider = gives();
    add("p.ok", provider);
    expect(registry.list(contextProviderPoint).map((c) => c.value)).toEqual([provider]);
    for (const bad of [
      null,
      {},
      { label: "", collect() {} },
      { label: "x" },
      { ...provider, watch: 1 },
    ]) {
      expect(() => add("p.bad", bad)).toThrow("needs a label and collect");
    }
  });
});
