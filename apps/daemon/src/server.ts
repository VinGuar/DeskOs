import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import {
  type AuditEntry,
  type EventBus,
  NotPendingError,
  panelPoint,
  type Subscription,
  VOCABULARY_KEYS,
} from "@deskos/core";
import { getRequestListener } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { type WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { registerChatRoutes } from "./chat-routes.ts";
import { registerConnectorRoutes } from "./connector-routes.ts";
import type { DeskModes } from "./desk-modes.ts";
import { registerJobRoutes } from "./job-routes.ts";
import { registerModeRoutes } from "./mode-routes.ts";
import { registerNoteRoutes } from "./note-routes.ts";
import {
  bearerToken,
  contentSecurityPolicy,
  hostAllowed,
  offeredProtocols,
  originAllowed,
  protocolToken,
  tokensEqual,
  WS_PROTOCOL,
} from "./security.ts";
import { registerTriageRoutes } from "./triage-routes.ts";
import { registerWorkRoutes } from "./work-routes.ts";
import { ApprovalBlockedError, type WorkspaceRuntime } from "./workspace-runtime.ts";

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_WS_MESSAGE_BYTES = 64 * 1024;
const MAX_BAD_FRAMES = 5;
/** HTTP line break, built from char codes so no formatter can turn it into a raw line break. */
const CRLF = String.fromCharCode(13, 10);
const MAX_TOPICS = 20;

export interface Automation {
  pause(): Promise<void>;
  resume(): Promise<void>;
  isPaused(): boolean;
}

export interface DaemonServerOptions {
  token: string;
  /** 0 picks a free port. */
  port: number;
  bus: EventBus;
  workspaces: () => ReadonlyMap<string, WorkspaceRuntime>;
  automation: Automation;
  modes: DeskModes;
  version: string;
  /** Built web UI (`apps/web/dist`). Without it `/` serves a placeholder page. */
  staticDir?: string;
  onError?: (err: unknown) => void;
}

const noteBody = z.object({ note: z.string().max(500).optional() }).strict();
const auditQuery = z.object({
  action: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]*(\.\*)?$/)
    .optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  /** "0" leaves out what the regular syncs read: there are hundreds a day. */
  syncs: z.enum(["0", "1"]).default("1"),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
/** A read nobody asked for by name. One a feature made stays in sight. */
const isSync = (e: AuditEntry): boolean =>
  e.action === "connector.read" && e.actor.type === "system";

const clientFrame = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    workspace_id: z.string().min(1),
    topics: z.array(z.string().min(1).max(100)).min(1).max(MAX_TOPICS),
  }),
  z.object({ type: z.literal("unsubscribe"), workspace_id: z.string().min(1) }),
  z.object({ type: z.literal("ping") }),
]);

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const SHELL = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>DeskOS</title></head>
<body><main><h1>DeskOS</h1><p>The daemon is running. The interface arrives in a later build.</p></main></body></html>
`;

/**
 * The daemon's HTTP and WebSocket front door, bound to 127.0.0.1. Design and
 * threat model: DECISIONS.md "Daemon HTTP and WebSocket (M1-T07)".
 */
export class DaemonServer {
  readonly #opts: DaemonServerOptions;
  readonly #onError: (err: unknown) => void;
  readonly #wss: WebSocketServer;
  readonly #clients = new Set<WebSocket>();
  #server: Server | null = null;
  #port = 0;

  constructor(opts: DaemonServerOptions) {
    this.#opts = opts;
    this.#onError = opts.onError ?? (() => {});
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_MESSAGE_BYTES,
      handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
    });
  }

  get port(): number {
    return this.#port;
  }

  /** The address actually bound, for checks. */
  get address(): string | null {
    const info = this.#server?.address();
    return typeof info === "object" && info ? info.address : null;
  }

  async start(): Promise<number> {
    if (this.#server) throw new Error("server already started");
    // Leave the global Request and Response alone: connectors use fetch in this process.
    const listener = getRequestListener(this.#app().fetch, { overrideGlobalObjects: false });
    const server = createServer((req, res) => {
      // Checked before routing: DNS rebinding (Host) and foreign pages (Origin).
      if (!hostAllowed(req.headers.host, this.#port)) {
        res.writeHead(421, { "content-type": "text/plain", connection: "close" });
        res.end("misdirected request");
        return;
      }
      if (!originAllowed(req.headers.origin, this.#port)) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden origin");
        return;
      }
      // Body cap, enforced before anything reads the body. API bodies are small
      // JSON with a known length; streaming bodies are refused.
      if (req.headers["transfer-encoding"] !== undefined) {
        res.writeHead(411, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "length_required" }));
        return;
      }
      const length = Number(req.headers["content-length"] ?? 0);
      if (!Number.isFinite(length) || length > MAX_BODY_BYTES) {
        res.writeHead(413, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "body_too_large" }));
        return;
      }
      listener(req, res).catch((err: unknown) => this.#report(err));
    });
    server.on("upgrade", (req, socket, head) => this.#upgrade(req, socket, head));
    server.on("clientError", (_err, socket) => {
      socket.destroy();
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#opts.port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    this.#port = typeof address === "object" && address ? address.port : this.#opts.port;
    return this.#port;
  }

  async stop(): Promise<void> {
    for (const ws of this.#clients) ws.close(1001, "daemon stopping");
    this.#wss.close();
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  #app(): Hono {
    const app = new Hono();
    app.use("*", async (c, next) => {
      await next();
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Frame-Options", "DENY");
      c.header("Cross-Origin-Resource-Policy", "same-origin");
    });
    app.on("OPTIONS", "*", (c) => c.text("method not allowed", 405));
    app.get("/", (c) => this.#page(c));

    const api = new Hono();
    api.use("*", async (c, next) => {
      c.header("Cache-Control", "no-store");
      const given = bearerToken(c.req.header("authorization"));
      if (given === null || !tokensEqual(given, this.#opts.token)) {
        c.header("WWW-Authenticate", "Bearer");
        return c.json({ error: "unauthorized" }, 401);
      }
      await next();
    });

    api.get("/health", (c) =>
      c.json({ ok: true, version: this.#opts.version, paused: this.#opts.automation.isPaused() }),
    );
    api.get("/workspaces", (c) =>
      c.json({
        workspaces: [...this.#opts.workspaces().values()].map((w) => ({
          id: w.id,
          name: w.config.name,
          type: w.config.type,
        })),
      }),
    );
    api.get("/workspaces/:ws/approvals", (c) =>
      this.#withWorkspace(c, (w) =>
        c.json({
          pending: w.pending().map((p) => ({ ...p, blocked: w.blocked(p) })),
          unsent: w.unsent.list(),
        }),
      ),
    );
    api.post("/workspaces/:ws/approvals/:id/approve", (c) =>
      this.#withWorkspace(c, async (w) => {
        const body = await readBody(c, noteBody);
        if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
        try {
          const a = await w.approve(c.req.param("id"), body.value.note);
          return c.json({
            approval: {
              id: a.id,
              pending_id: a.pending_id,
              approved_at: a.approved_at,
              expires_at: a.expires_at,
            },
          });
        } catch (err) {
          if (err instanceof NotPendingError) return c.json({ error: "not_pending" }, 404);
          if (err instanceof ApprovalBlockedError) {
            return c.json({ error: "blocked", detail: err.message }, 409);
          }
          throw err;
        }
      }),
    );
    api.delete("/workspaces/:ws/approvals/unsent/:id", (c) =>
      this.#withWorkspace(c, async (w) =>
        (await w.unsent.dismiss(c.req.param("id")))
          ? c.json({ dismissed: true })
          : c.json({ error: "unknown_unsent" }, 404),
      ),
    );
    api.post("/workspaces/:ws/approvals/:id/reject", (c) =>
      this.#withWorkspace(c, async (w) => {
        const body = await readBody(c, noteBody);
        if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
        try {
          return c.json({ rejection: await w.reject(c.req.param("id"), body.value.note) });
        } catch (err) {
          if (err instanceof NotPendingError) return c.json({ error: "not_pending" }, 404);
          throw err;
        }
      }),
    );
    api.get("/workspaces/:ws/audit", (c) =>
      this.#withWorkspace(c, async (w) => {
        const q = auditQuery.safeParse(c.req.query());
        if (!q.success) return c.json({ error: "bad_request", detail: q.error.message }, 400);
        const { limit, syncs, ...filter } = q.data;
        const result = await w.audit.read(stripUndefined(filter));
        const entries = syncs === "1" ? result.entries : result.entries.filter((e) => !isSync(e));
        return c.json({
          entries: entries.slice(-limit),
          total: entries.length,
          skipped: result.skipped.length,
        });
      }),
    );
    api.get("/workspaces/:ws/packs", (c) =>
      this.#withWorkspace(c, (w) => c.json({ packs: w.packs.status() })),
    );
    api.get("/workspaces/:ws/panels", (c) =>
      this.#withWorkspace(c, (w) => c.json({ panels: w.packs.contributions(panelPoint) })),
    );
    api.get("/workspaces/:ws/vocabulary", (c) =>
      this.#withWorkspace(c, (w) =>
        c.json({
          vocabulary: Object.fromEntries(
            VOCABULARY_KEYS.map((k) => [
              k,
              { singular: w.packs.label(k), plural: w.packs.label(k, { plural: true }) },
            ]),
          ),
        }),
      ),
    );
    registerJobRoutes(api, (c, fn) => this.#withWorkspace(c, fn), readBody);
    registerChatRoutes(api, (c, fn) => this.#withWorkspace(c, fn), readBody);
    registerNoteRoutes(api, (c, fn) => this.#withWorkspace(c, fn));
    registerTriageRoutes(api, (c, fn) => this.#withWorkspace(c, fn), readBody);
    registerWorkRoutes(api, (c, fn) => this.#withWorkspace(c, fn), readBody, this.#opts.modes);
    registerConnectorRoutes(api, (c, fn) => this.#withWorkspace(c, fn), readBody);
    registerModeRoutes(api, (c, fn) => this.#withWorkspace(c, fn), readBody, this.#opts.modes);
    api.get("/automation", (c) => c.json({ paused: this.#opts.automation.isPaused() }));
    api.post("/automation/pause", async (c) => {
      await this.#opts.automation.pause();
      return c.json({ paused: this.#opts.automation.isPaused() });
    });
    api.post("/automation/resume", async (c) => {
      await this.#opts.automation.resume();
      return c.json({ paused: this.#opts.automation.isPaused() });
    });

    app.route("/api", api);
    app.get("*", (c) => this.#static(c));
    app.notFound((c) => c.json({ error: "not_found" }, 404));
    app.onError((err, c) => {
      this.#report(err);
      return c.json({ error: "internal" }, 500);
    });
    return app;
  }

  /** The UI entry page: the built index.html, or the placeholder. Never cached. */
  async #page(c: Context): Promise<Response> {
    c.header("Content-Security-Policy", contentSecurityPolicy(this.#port));
    c.header("Cache-Control", "no-store");
    const dir = this.#opts.staticDir;
    if (dir) {
      const html = await readFile(path.join(dir, "index.html"), "utf8").catch(() => null);
      if (html !== null) return c.html(html);
    }
    return c.html(SHELL);
  }

  /**
   * Files from the built UI. Only regular files inside staticDir, no dot
   * segments, no listings. Unknown paths without an extension get the entry
   * page so client-side routes work.
   */
  async #static(c: Context): Promise<Response> {
    const dir = this.#opts.staticDir;
    const pathname = c.req.path;
    if (!dir || pathname.startsWith("/api/") || pathname === "/ws") {
      return c.json({ error: "not_found" }, 404);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return c.json({ error: "not_found" }, 404);
    }
    const segments = decoded.split("/").filter((seg) => seg.length > 0);
    if (segments.some((seg) => seg.startsWith(".") || seg.includes("\\") || seg.includes(":"))) {
      return c.json({ error: "not_found" }, 404);
    }
    const root = path.resolve(dir);
    const file = path.resolve(root, ...segments);
    if (!file.startsWith(root + path.sep)) return c.json({ error: "not_found" }, 404);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) {
      return path.extname(file) === "" ? this.#page(c) : c.json({ error: "not_found" }, 404);
    }
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()];
    if (!type) return c.json({ error: "not_found" }, 404);
    const body = await readFile(file);
    c.header("Content-Type", type);
    c.header(
      "Cache-Control",
      segments[0] === "assets" ? "public, max-age=31536000, immutable" : "no-cache",
    );
    return c.body(body);
  }

  async #withWorkspace(
    c: Context,
    fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
  ): Promise<Response> {
    const w = this.#opts.workspaces().get(c.req.param("ws") ?? "");
    if (!w) return c.json({ error: "unknown_workspace" }, 404);
    return fn(w);
  }

  #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refusal = this.#upgradeRefusal(req);
    if (refusal) {
      const [status, text] = refusal;
      socket.end(
        [`HTTP/1.1 ${status} ${text}`, "Connection: close", "Content-Length: 0", "", ""].join(CRLF),
      );
      socket.destroy();
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#connected(ws));
  }

  /** Why an upgrade must be refused, or null. Same checks as HTTP, plus the token and protocol. */
  #upgradeRefusal(req: IncomingMessage): [number, string] | null {
    const url = new URL(req.url ?? "/", "http://placeholder");
    if (url.pathname !== "/ws") return [404, "Not Found"];
    if (!hostAllowed(req.headers.host, this.#port)) return [421, "Misdirected Request"];
    if (!originAllowed(req.headers.origin, this.#port)) return [403, "Forbidden"];
    const protocols = offeredProtocols(req.headers["sec-websocket-protocol"]);
    const given = bearerToken(req.headers.authorization) ?? protocolToken(protocols);
    if (given === null || !tokensEqual(given, this.#opts.token)) return [401, "Unauthorized"];
    if (!protocols.includes(WS_PROTOCOL)) return [400, "Bad Request"];
    return null;
  }

  #connected(ws: WebSocket): void {
    this.#clients.add(ws);
    const subs = new Map<string, Subscription[]>();
    let bad = 0;
    const send = (frame: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    const fail = (error: string) => {
      send({ type: "error", error });
      if (++bad >= MAX_BAD_FRAMES) ws.close(1008, "too many bad frames");
    };
    const drop = (workspaceId: string) => {
      for (const s of subs.get(workspaceId) ?? []) s.unsubscribe();
      subs.delete(workspaceId);
    };
    ws.on("message", (data, isBinary) => {
      if (isBinary) return fail("binary frames are not accepted");
      let frame: z.output<typeof clientFrame>;
      try {
        frame = clientFrame.parse(JSON.parse(String(data)));
      } catch {
        return fail("malformed frame");
      }
      if (frame.type === "ping") return send({ type: "pong" });
      if (!this.#opts.workspaces().has(frame.workspace_id)) return fail("unknown workspace");
      drop(frame.workspace_id);
      if (frame.type === "unsubscribe")
        return send({ type: "unsubscribed", workspace_id: frame.workspace_id });
      const list: Subscription[] = [];
      try {
        for (const pattern of frame.topics) {
          list.push(
            this.#opts.bus.subscribe(pattern, (event) => send({ type: "event", event }), {
              workspaceId: frame.workspace_id,
            }),
          );
        }
      } catch {
        for (const s of list) s.unsubscribe();
        return fail("invalid topic pattern");
      }
      subs.set(frame.workspace_id, list);
      send({ type: "subscribed", workspace_id: frame.workspace_id, topics: frame.topics });
    });
    ws.on("close", () => {
      for (const id of [...subs.keys()]) drop(id);
      this.#clients.delete(ws);
    });
    ws.on("error", (err) => this.#report(err));
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // A throwing reporter must not take the server down.
    }
  }
}

async function readBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; value: z.output<S> } | { ok: false; error: string }> {
  const text = await c.req.text();
  let json: unknown = {};
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: "body is not JSON" };
    }
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: parsed.error.message };
}

function stripUndefined<T extends Record<string, unknown>>(
  value: T,
): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}
