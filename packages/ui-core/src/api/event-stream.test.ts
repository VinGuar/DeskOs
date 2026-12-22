import { describe, expect, it } from "vitest";
import {
  EventStream,
  type SocketLike,
  type StreamStatus,
  topicMatches,
  WS_PROTOCOL,
} from "./event-stream.ts";

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly sent: unknown[] = [];
  readonly url: string;
  readonly protocols: string[];
  closedWith: number | undefined;

  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const timers: { cb: () => void; ms: number }[] = [];
  const statuses: StreamStatus[] = [];
  const stream = new EventStream({
    url: "ws://127.0.0.1:1/ws",
    token: "tok",
    socket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s;
    },
    setTimeout: (cb, ms) => {
      timers.push({ cb, ms });
      return timers.length;
    },
    clearTimeout: () => {},
    onStatus: (s) => statuses.push(s),
  });
  return { stream, sockets, timers, statuses };
}

const event = (workspace_id: string, topic = "approval.requested") => ({
  type: "event",
  event: { id: "e1", topic, workspace_id, at: "2026-01-01T00:00:00Z", payload: {} },
});

describe("EventStream", () => {
  it("offers the protocol and token subprotocol, and subscribes once open", () => {
    const { stream, sockets, statuses } = setup();
    const got: string[] = [];
    stream.subscribe("a", ["approval.*"], (e) => got.push(`${e.workspace_id}:${e.topic}`));
    stream.connect();
    const s = sockets[0] as FakeSocket;
    expect(s.protocols).toEqual([WS_PROTOCOL, "deskos.token.tok"]);
    expect(s.sent).toEqual([]);
    s.open();
    expect(s.sent).toEqual([{ type: "subscribe", workspace_id: "a", topics: ["approval.*"] }]);
    s.deliver(event("a"));
    s.deliver(event("b"));
    s.deliver("garbage");
    s.deliver({ type: "pong" });
    expect(got).toEqual(["a:approval.requested"]);
    expect(statuses).toEqual(["connecting", "open"]);
  });

  it("reconnects with growing delays and re-subscribes", () => {
    const { stream, sockets, timers } = setup();
    stream.subscribe("a", ["pack.*"], () => {});
    stream.connect();
    (sockets[0] as FakeSocket).drop();
    expect(timers.map((t) => t.ms)).toEqual([500]);
    timers[0]?.cb();
    (sockets[1] as FakeSocket).drop();
    timers[1]?.cb();
    (sockets[2] as FakeSocket).drop();
    expect(timers.map((t) => t.ms)).toEqual([500, 1000, 2000]);
    timers[2]?.cb();
    const s = sockets[3] as FakeSocket;
    s.open();
    expect(s.sent).toEqual([{ type: "subscribe", workspace_id: "a", topics: ["pack.*"] }]);
    // A successful open resets the backoff.
    s.drop();
    expect(timers.at(-1)?.ms).toBe(500);
  });

  it("lets several listeners watch one workspace, each with its own topics", () => {
    const { stream, sockets } = setup();
    const got: string[] = [];
    stream.connect();
    const s = sockets[0] as FakeSocket;
    s.open();
    const stopShell = stream.subscribe("a", ["job.*", "approval.*"], (e) =>
      got.push(`shell:${e.topic}`),
    );
    stream.subscribe("a", ["chat.*", "job.*"], (e) => got.push(`chat:${e.topic}`));
    stream.subscribe("b", ["*"], (e) => got.push(`b:${e.topic}`));
    // The daemon keeps one subscription per workspace: it gets the union.
    expect(s.sent).toEqual([
      { type: "subscribe", workspace_id: "a", topics: ["job.*", "approval.*"] },
      { type: "subscribe", workspace_id: "a", topics: ["job.*", "approval.*", "chat.*"] },
      { type: "subscribe", workspace_id: "b", topics: ["*"] },
    ]);
    s.deliver(event("a", "chat.delta"));
    s.deliver(event("a", "job.state"));
    s.deliver(event("a", "approval.requested"));
    s.deliver(event("a", "pack.enabled"));
    s.deliver(event("b", "chat.delta"));
    expect(got).toEqual([
      "chat:chat.delta",
      "shell:job.state",
      "chat:job.state",
      "shell:approval.requested",
      "b:chat.delta",
    ]);
    // Removing one listener narrows the daemon's subscription to what is left.
    stopShell();
    expect(s.sent.at(-1)).toEqual({
      type: "subscribe",
      workspace_id: "a",
      topics: ["chat.*", "job.*"],
    });
  });

  it("matches topics the way the daemon bus does", () => {
    expect(topicMatches("*", "chat.delta")).toBe(true);
    expect(topicMatches("chat.*", "chat.delta")).toBe(true);
    expect(topicMatches("chat.*", "chatter.x")).toBe(false);
    expect(topicMatches("chat.delta", "chat.delta")).toBe(true);
    expect(topicMatches("chat.delta", "chat.message")).toBe(false);
  });

  it("unsubscribe stops delivery and tells the daemon; close stops reconnecting", () => {
    const { stream, sockets, timers } = setup();
    const got: string[] = [];
    stream.connect();
    const s = sockets[0] as FakeSocket;
    s.open();
    const stop = stream.subscribe("a", ["approval.*"], (e) => got.push(e.topic));
    const stopPack = stream.subscribe("a", ["pack.*"], (e) => got.push(`new:${e.topic}`));
    stop();
    stop();
    s.deliver(event("a", "pack.enabled"));
    s.deliver(event("a", "approval.requested"));
    expect(got).toEqual(["new:pack.enabled"]);
    stopPack();
    s.deliver(event("a", "pack.enabled"));
    expect(got).toEqual(["new:pack.enabled"]);
    expect(s.sent.at(-1)).toEqual({ type: "unsubscribe", workspace_id: "a" });
    const watched: StreamStatus[] = [];
    const unwatch = stream.watchStatus((st) => watched.push(st));
    stream.close();
    unwatch();
    expect(s.closedWith).toBe(1000);
    expect(stream.status).toBe("closed");
    expect(watched).toEqual(["closed"]);
    s.drop();
    expect(timers).toEqual([]);
    stream.connect();
    expect(sockets).toHaveLength(1);
  });
});
