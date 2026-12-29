import { type FetchPage, fetchPageSchema } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { McpClient } from "./client.ts";
import { McpBridgeConnector } from "./connector.ts";
import type { McpDocument, ToolCall } from "./document.ts";
import { type Asked, FakeServer, legacyServer, modernServer, type Said } from "./fake-server.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

type Listed = Record<string, unknown> & { uri: string };
type Answer = (asked: Asked, server: FakeServer) => Said;

const text = (value: string): Said => ({ result: { contents: [{ uri: "x", text: value }] } });
const refusal: Said = { error: { code: -32602, message: "private words" } };

/** A server with notes by address. `on` answers first; undefined leaves it to the notes. */
function setup(
  opts: { calls?: ToolCall[]; maxResources?: number; make?: (answer: Answer) => FakeServer } = {},
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const notes = new Map<string, string>();
  const state = {
    clock,
    notes,
    /** Replaces the listing made from `notes`. */
    listing: null as Listed[] | null,
    pageSize: 1000,
    tools: ["search"],
    on: ((): Said | undefined => undefined) as (
      asked: Asked,
      server: FakeServer,
    ) => Said | undefined,
    asked: [] as Asked[],
    starts: 0,
  };
  const answer: Answer = (asked, server) => {
    state.asked.push(asked);
    const special = state.on(asked, server);
    if (special !== undefined) return special;
    if (asked.method === "resources/list") {
      const all =
        state.listing ?? [...notes.keys()].map((uri) => ({ uri, name: `Name of ${uri}` }));
      const from = Number(asked.params.cursor ?? 0);
      const to = from + state.pageSize;
      return {
        result: {
          resources: all.slice(from, to),
          ...(to < all.length ? { nextCursor: String(to) } : {}),
        },
      };
    }
    if (asked.method === "resources/read") {
      const note = notes.get(String(asked.params.uri));
      return note === undefined ? refusal : text(note);
    }
    if (asked.method === "tools/list") {
      return { result: { tools: state.tools.map((name) => ({ name })) } };
    }
    return { result: { content: [{ type: "text", text: "found" }] } };
  };
  const client = new McpClient({
    clock,
    tools: (opts.calls ?? []).map((c) => c.tool),
    start: () => {
      state.starts++;
      return (opts.make ?? modernServer)(answer);
    },
  });
  const make = (calls = opts.calls ?? []) =>
    new McpBridgeConnector({
      id: "bridge",
      client,
      calls,
      stateDir: t.dir,
      clock,
      ...(opts.maxResources === undefined ? {} : { maxResources: opts.maxResources }),
    });
  let connector = make();
  let cursor: string | null = null;
  const signal = new AbortController().signal;
  return Object.assign(state, {
    health: () => connector.health(signal),
    restart: (calls?: ToolCall[]) => {
      connector = make(calls);
    },
    fetchFrom: (from: string | null, s = signal) => connector.fetchSince(from, s),
    /** One call, going on from the last. */
    async next(): Promise<FetchPage> {
      const page = fetchPageSchema.parse(await connector.fetchSince(cursor, signal));
      cursor = page.next;
      return page;
    },
    reads: () =>
      state.asked.filter((a) => a.method === "resources/read").map((a) => String(a.params.uri)),
  });
}

const data = (page: FetchPage) => page.items.map((i) => i.data as McpDocument);
const said = (page: FetchPage) => data(page).map((d) => d.address ?? d.tool ?? "gone");

describe("McpBridgeConnector", () => {
  it.each([
    ["modern", modernServer],
    ["older", legacyServer],
  ])("hands over what a %s server holds once, then only what changed", async (_, make) => {
    const s = setup({ make });
    s.notes.set("note:a", "# A\r\n\r\n\r\n\r\nShip it.  ").set("note:b", "b").set("note:c", "c");
    const first = await s.next();
    expect(said(first)).toEqual(["note:a", "note:b", "note:c"]);
    expect(first.more).toBe(false);
    const a = first.items[0];
    expect(a).toEqual({
      source_id: expect.stringMatching(/^resource:[\w-]{43}$/),
      kind: "docs.document",
      raw: ["text"],
      data: {
        id: a?.source_id,
        type: "document",
        title: "Name of note:a",
        address: "note:a",
        text: "# A\n\nShip it.",
      },
    });
    const quiet = await s.next();
    expect(quiet).toEqual({ items: [], next: first.next, more: false });

    s.notes.set("note:a", "Wait.").set("note:d", "d");
    s.notes.delete("note:b");
    s.restart();
    const second = await s.next();
    expect(said(second)).toEqual(["gone", "note:a", "note:d"]);
    const id = first.items[1]?.source_id;
    expect(second.items[0]).toEqual({
      source_id: id,
      kind: "docs.document",
      data: { id, status: "deleted" },
    });
    expect(second.items[1]?.source_id).toBe(a?.source_id);
    expect((await s.next()).items).toEqual([]);
  });

  it("uses the time a resource claims as its date, never as a reason to read or skip", async () => {
    const s = setup();
    const at = (lastModified: string) => {
      s.listing = [{ uri: "note:a", name: "", title: " A ", annotations: { lastModified } }];
    };
    s.notes.set("note:a", "one");
    at("2025-12-01T10:00:00+01:00");
    const [item] = (await s.next()).items;
    expect(item).toMatchObject({ occurred_at: "2025-12-01T09:00:00.000Z", data: { title: "A" } });
    at("2025-12-02T10:00:00Z");
    expect((await s.next()).items).toEqual([]);
    s.notes.set("note:a", "two");
    expect((await s.next()).items).toHaveLength(1);
    s.notes.set("note:a", "three");
    at("soon");
    expect((await s.next()).items[0]).not.toHaveProperty("occurred_at");
  });

  it("says what has no text, and does not ask for it when the listing tells", async () => {
    const s = setup();
    s.listing = [
      { uri: "pic", name: "pic", mimeType: "image/png" },
      { uri: "big", name: "big", size: 6 * 1024 * 1024 },
      { uri: "zip", name: "zip" },
      { uri: "page", name: "page" },
      { uri: "long", name: "long" },
      { uri: "empty", name: "empty" },
    ];
    s.notes.set("long", "x".repeat(100_001));
    s.on = ({ method, params }) => {
      if (method !== "resources/read") return undefined;
      if (params.uri === "zip") return { result: { contents: [{ uri: "zip", blob: "AAAA" }] } };
      if (params.uri === "empty") return { result: { contents: [] } };
      if (params.uri !== "page") return undefined;
      const html = "<style>p{}</style><p>Hello &amp; bye</p>";
      return {
        result: {
          contents: [
            { uri: "page", mimeType: "text/html; charset=utf-8", text: html },
            { uri: "page/2", text: "more" },
          ],
        },
      };
    };
    const page = await s.next();
    expect(data(page).map((d) => [d.title, d.unread ?? d.text.slice(0, 30)])).toEqual([
      ["pic", "not_text"],
      ["big", "too_large"],
      ["zip", "not_text"],
      ["page", "Hello & bye\n\nmore"],
      ["long", "x".repeat(30)],
      ["empty", ""],
    ]);
    expect(data(page)[4]).toMatchObject({ text_cut: true });
    expect(data(page)[4]?.text).toHaveLength(100_000);
    expect(s.reads()).toEqual(["zip", "page", "long", "empty"]);
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("follows the results of listed tools, one document for each set of arguments", async () => {
    const calls: ToolCall[] = [
      { tool: "search", args: { q: "mine", n: 1 }, title: "My tasks" },
      { tool: "search" },
    ];
    const s = setup({ calls });
    let result: Record<string, unknown> = {
      content: [
        { type: "text", text: "one" },
        { type: "image", data: "AAAA" },
        { type: "resource", resource: { uri: "r", text: "two" } },
      ],
    };
    s.on = ({ method }) => (method === "tools/call" ? { result } : undefined);
    const first = await s.next();
    expect(data(first)).toEqual([
      {
        id: expect.stringMatching(/^result:[\w-]{43}$/),
        type: "document",
        title: "My tasks",
        tool: "search",
        text: "one\n\ntwo",
      },
      expect.objectContaining({ title: "search", text: "one\n\ntwo" }),
    ]);
    const asked = s.asked.filter((a) => a.method === "tools/call").map((a) => a.params.arguments);
    expect(asked).toEqual([{ q: "mine", n: 1 }, {}]);

    result = { content: [], structuredContent: { open: 2 } };
    expect(data(await s.next()).map((d) => d.text)).toEqual(Array(2).fill('{"open":2}'));
    // Deep data indented grows with its depth, on the daemon's only thread: it is not indented.
    let deep: unknown = Array(200_000).fill(1);
    for (let i = 0; i < 1000; i++) deep = [deep];
    result = { content: [], structuredContent: deep };
    const started = performance.now();
    const texts = data(await s.next()).map((d) => d.text?.slice(0, 3));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(texts).toEqual(["[[[", "[[["]);
    result = { content: [{ type: "image", data: "AAAA" }] };
    expect(data(await s.next()).map((d) => d.unread)).toEqual(["not_text", "not_text"]);

    // The order of arguments does not matter, and a call taken off the list is gone.
    s.restart([{ tool: "search", args: { n: 1, q: "mine" }, title: "My tasks" }]);
    const last = await s.next();
    expect(last.items.map((i) => i.data)).toEqual([
      { id: first.items[1]?.source_id, status: "deleted" },
    ]);
  });

  it("keeps what it knew of something that fails, counts it, and goes on", async () => {
    const s = setup({ calls: [{ tool: "search" }] });
    s.notes.set("a", "a").set("b", "b");
    await s.next();
    s.notes.set("a", "a2").set("b", "b2").set("c", "c");
    s.on = ({ method, params }) => {
      if (method === "tools/call") return { result: { content: [], isError: true } };
      if (params.uri === "a") return refusal;
      return params.uri === "c" ? { result: { contents: "what" } } : undefined;
    };
    const page = await s.next();
    expect([said(page), page.more]).toEqual([["b"], false]);
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "resources or tools that could not be read: 3",
    });
    s.on = () => undefined;
    // Never handed over, so nothing to say when it goes.
    s.notes.delete("c");
    expect(said(await s.next())).toEqual(["a"]);
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("a resource that ends the server or hangs costs one sync, and is asked for last", async () => {
    for (const how of ["ends", "hangs"]) {
      const s = setup();
      s.notes.set("bad", "").set("a", "a").set("b", "b");
      s.on = ({ params }, server) => {
        if (params.uri !== "bad") return undefined;
        if (how === "ends") server.exit(1);
        return null;
      };
      /** One call. The clock moves once the bad one is asked for. */
      const nextPast = async (reads: number) => {
        const call = s.next();
        await expect.poll(() => s.reads().length, { timeout: 10_000 }).toBe(reads);
        if (how === "hangs") await s.clock.tick(20_000);
        return call;
      };
      expect(await nextPast(1)).toMatchObject({ items: [], more: false });
      expect(await s.health()).toMatchObject({ status: "degraded" });
      const second = await s.next();
      expect([said(second), second.more]).toEqual([["a", "b"], false]);
      expect(s.reads()).toEqual(["bad", "a", "b"]);
      expect(s.starts).toBe(2);
      // The next round gets to the good ones first.
      s.notes.set("b", "b2");
      expect(said(await nextPast(6))).toEqual(["b"]);
      expect(s.reads().slice(3)).toEqual(["a", "b", "bad"]);
    }
  });

  it("deletes nothing when the listing fails halfway", async () => {
    const s = setup();
    s.notes.set("a", "a").set("b", "b");
    const first = await s.next();
    s.pageSize = 1;
    s.on = ({ params }) => (params.cursor === "1" ? refusal : undefined);
    await expect(s.next()).rejects.toThrow("error -32602 for resources/list");
    s.on = () => undefined;
    expect(await s.next()).toEqual({ items: [], next: first.next, more: false });
  });

  it("takes several calls for a lot, across restarts, and then starts a new round", async () => {
    const s = setup();
    s.pageSize = 40;
    for (let i = 0; i < 230; i++) s.notes.set(`n${i}`, "x");
    const sizes: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const page = await s.next();
      sizes.push([page.items.length, page.more]);
      s.restart();
    }
    expect(sizes).toEqual([
      [100, true],
      [100, true],
      [30, false],
    ]);
    expect(new Set(s.reads()).size).toBe(230);
    expect((await s.next()).items).toEqual([]);
    expect(s.reads()).toHaveLength(460);
    s.notes.clear();
    expect([(await s.next()).items.length, (await s.next()).items.length]).toEqual([100, 100]);
    expect(await s.next()).toMatchObject({ items: { length: 30 }, more: false });
  });

  it("stops after a while, but reads at least one thing per call", async () => {
    const s = setup();
    s.notes.set("a", "a").set("b", "b").set("c", "c");
    s.on = ({ method }) => {
      s.clock.advance(method === "resources/list" ? 16_000 : 0);
      return undefined;
    };
    const pages = [await s.next(), await s.next(), await s.next()];
    expect(pages.map((p) => [said(p), p.more])).toEqual([
      [["a"], true],
      [["b"], true],
      [["c"], false],
    ]);
  });

  it("follows only so many resources, and calls none gone that it cannot see", async () => {
    const s = setup({ maxResources: 2, calls: [{ tool: "search" }] });
    s.notes.set("a", "a").set("b", "b");
    expect((await s.next()).items).toHaveLength(3);
    expect(await s.health()).toEqual({ status: "ok" });
    s.listing = ["new", "a", "b"].map((uri) => ({ uri, name: `Name of ${uri}` }));
    s.notes.set("new", "new");
    s.restart([]);
    // The tool is off the list, which is the owner's and never cut.
    expect(said(await s.next())).toEqual(["gone", "new"]);
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "the MCP server has too much: only 2 resources are followed",
    });
    s.listing = ["new", "a"].map((uri) => ({ uri, name: `Name of ${uri}` }));
    expect(said(await s.next())).toEqual(["gone"]);
  });

  it("gives up on a listing that goes in circles", async () => {
    const s = setup();
    s.on = ({ method }) =>
      method === "resources/list"
        ? { result: { resources: [{ uri: "a", name: "a" }], nextCursor: "again" } }
        : undefined;
    s.notes.set("a", "a");
    expect(said(await s.next())).toEqual(["a"]);
    expect(s.asked.filter((a) => a.method === "resources/list")).toHaveLength(100);
    expect(await s.health()).toMatchObject({ status: "degraded" });
  });

  it("starts over with a cursor it cannot use", async () => {
    const s = setup();
    s.notes.set("a", "a");
    await s.next();
    for (const cursor of ["{", '{"v":2}', JSON.stringify({ v: 1, seen: "0".repeat(32) })]) {
      expect((await s.fetchFrom(cursor)).items).toHaveLength(1);
    }
  });

  it("hands over nothing when the caller leaves", async () => {
    const s = setup();
    s.notes.set("a", "a");
    const caller = new AbortController();
    s.on = ({ method }) => {
      if (method !== "resources/read") return undefined;
      caller.abort(new Error("left"));
      return null;
    };
    await expect(s.fetchFrom(null, caller.signal)).rejects.toThrow("left");
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("health names listed tools the server does not have", async () => {
    const calls = ["search", "a", "b", "c", "d", "a"].map((tool) => ({ tool }));
    const s = setup({ calls });
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "tools the MCP server does not have: a, b, c, and 1 more",
    });
    s.tools = ["search", "a", "b", "c", "d"];
    expect(await s.health()).toEqual({ status: "ok" });
  });
});

describe("McpBridgeConnector, a server that offers little", () => {
  const bare = (capabilities: Record<string, unknown>) => (answer: Answer) =>
    new FakeServer((asked, server) =>
      asked.method === "server/discover"
        ? { result: { supportedVersions: ["2026-07-28"], capabilities } }
        : answer(asked, server),
    );

  it("asks for no resources, and says so when nothing is left to follow", async () => {
    const s = setup({ make: bare({ tools: {} }) });
    expect(await s.next()).toMatchObject({ items: [], more: false });
    expect(s.asked).toEqual([]);
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "the MCP server has no resources, and no tools are listed for it",
    });
  });

  it("misses every listed tool of a server without tools", async () => {
    const s = setup({ make: bare({ resources: {} }), calls: [{ tool: "search" }] });
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "tools the MCP server does not have: search",
    });
    expect(s.asked).toEqual([]);
  });
});
