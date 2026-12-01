import { z } from "zod";

export const WS_PROTOCOL = "deskos.v1";
export const WS_TOKEN_PREFIX = "deskos.token.";

const busEventSchema = z.looseObject({
  id: z.string(),
  topic: z.string(),
  workspace_id: z.string(),
  at: z.string(),
  payload: z.unknown(),
});
export type StreamEvent = z.output<typeof busEventSchema>;

const serverFrame = z.union([
  z.object({ type: z.literal("event"), event: busEventSchema }),
  z.looseObject({ type: z.enum(["subscribed", "unsubscribed", "pong", "error"]) }),
]);

/** The browser WebSocket surface this client uses. `ws` in Node matches it too. */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type SocketFactory = (url: string, protocols: string[]) => SocketLike;

export type StreamStatus = "connecting" | "open" | "closed";

export interface EventStreamOptions {
  /** `ws://127.0.0.1:<port>/ws` */
  url: string;
  token: string;
  socket: SocketFactory;
  /** Defaults to the global timers. */
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  onStatus?: (status: StreamStatus) => void;
}

const OPEN = 1;
const BACKOFF_MS = [500, 1000, 2000, 5000, 10_000, 30_000];

/**
 * One WebSocket to the daemon with per-workspace subscriptions. Reconnects
 * with capped backoff and re-sends subscriptions after each reconnect.
 */
export class EventStream {
  readonly #opts: EventStreamOptions;
  readonly #setTimeout: (cb: () => void, ms: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  readonly #subs = new Map<string, { topics: string[]; listener: (e: StreamEvent) => void }>();
  #socket: SocketLike | null = null;
  #retry: unknown = null;
  #attempt = 0;
  #closed = false;
  #status: StreamStatus = "closed";
  readonly #statusListeners = new Set<(status: StreamStatus) => void>();

  constructor(opts: EventStreamOptions) {
    this.#opts = opts;
    this.#setTimeout = opts.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
    this.#clearTimeout =
      opts.clearTimeout ??
      ((h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>));
  }

  get status(): StreamStatus {
    return this.#status;
  }

  /** Calls listener on every status change. Returns a function that stops it. */
  watchStatus(listener: (status: StreamStatus) => void): () => void {
    this.#statusListeners.add(listener);
    return () => {
      this.#statusListeners.delete(listener);
    };
  }

  connect(): void {
    if (this.#closed || this.#socket) return;
    this.#setStatus("connecting");
    const socket = this.#opts.socket(this.#opts.url, [
      WS_PROTOCOL,
      `${WS_TOKEN_PREFIX}${this.#opts.token}`,
    ]);
    this.#socket = socket;
    socket.onopen = () => {
      this.#attempt = 0;
      this.#setStatus("open");
      for (const [id, sub] of this.#subs) this.#sendSubscribe(id, sub.topics);
    };
    socket.onmessage = (ev) => this.#receive(ev.data);
    socket.onclose = () => {
      this.#socket = null;
      this.#setStatus("closed");
      if (!this.#closed) this.#scheduleReconnect();
    };
    socket.onerror = () => {
      // onclose follows and handles the retry.
    };
  }

  /** Replaces any earlier subscription for this workspace. Returns an unsubscribe function. */
  subscribe(workspaceId: string, topics: string[], listener: (e: StreamEvent) => void): () => void {
    const entry = { topics, listener };
    this.#subs.set(workspaceId, entry);
    this.#sendSubscribe(workspaceId, topics);
    return () => {
      if (this.#subs.get(workspaceId) !== entry) return;
      this.#subs.delete(workspaceId);
      this.#send({ type: "unsubscribe", workspace_id: workspaceId });
    };
  }

  close(): void {
    this.#closed = true;
    if (this.#retry !== null) this.#clearTimeout(this.#retry);
    this.#retry = null;
    this.#socket?.close(1000, "closing");
    this.#socket = null;
    this.#setStatus("closed");
  }

  #receive(data: unknown): void {
    let frame: z.output<typeof serverFrame>;
    try {
      frame = serverFrame.parse(JSON.parse(String(data)));
    } catch {
      return;
    }
    if (frame.type !== "event" || !("event" in frame)) return;
    const event = frame.event as StreamEvent;
    this.#subs.get(event.workspace_id)?.listener(event);
  }

  #sendSubscribe(workspaceId: string, topics: string[]): void {
    this.#send({ type: "subscribe", workspace_id: workspaceId, topics });
  }

  #send(frame: unknown): void {
    if (this.#socket && this.#socket.readyState === OPEN) this.#socket.send(JSON.stringify(frame));
  }

  #scheduleReconnect(): void {
    const delay = BACKOFF_MS[Math.min(this.#attempt, BACKOFF_MS.length - 1)] as number;
    this.#attempt++;
    this.#retry = this.#setTimeout(() => {
      this.#retry = null;
      this.connect();
    }, delay);
  }

  #setStatus(status: StreamStatus): void {
    if (status === this.#status) return;
    this.#status = status;
    this.#opts.onStatus?.(status);
    for (const listener of this.#statusListeners) listener(status);
  }
}
