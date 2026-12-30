import {
  AiDisabledError,
  NoSuchTriageItemError,
  ReplyNotPossibleError,
  ReplyWaitingError,
  SuggestionBusyError,
  type SuggestionState,
  TRIAGE_PRIORITIES,
  type TriageItem,
  TriageItemChangedError,
} from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

/** Most items one answer lists. `total` says how many there are. */
export const MAX_TRIAGE_ITEMS = 500;

const priorityBody = z
  .object({
    thread: z.string().min(1),
    item: z.string().min(1),
    priority: z.enum(TRIAGE_PRIORITIES).nullable(),
  })
  .strict();

const suggestionBody = z.object({ thread: z.string().min(1), item: z.string().min(1) }).strict();

/** What one answer takes at most. Connectors have limits of their own, mostly lower. */
const MAX_REPLY_CHARS = 20_000;
const replyBody = suggestionBody.extend({ text: z.string().trim().min(1).max(MAX_REPLY_CHARS) });

type ReadBody = <S extends z.ZodType>(
  c: Context,
  schema: S,
) => Promise<{ ok: true; value: z.output<S> } | { ok: false; error: string }>;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/**
 * What waits on the owner in a workspace (F4), the most pressing first. What can
 * be done here: say that an item has the wrong priority, ask a model what it
 * asks and for a reply to start from, and put a reply in the Approvals inbox.
 * Nothing here sends anything.
 */
export function registerTriageRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/triage", (c) =>
    withWorkspace(c, async (w) => {
      const all = await w.triage.read();
      const states = w.suggestions.follow(all);
      const shown = all.slice(0, MAX_TRIAGE_ITEMS);
      const replies = w.replies.follow(shown);
      return c.json({
        items: shown.map((i, n) => ({
          ...viewOf(i),
          ...replies[n],
          ...suggestionOf(states.get(i.id)),
        })),
        total: all.length,
      });
    }),
  );

  // Threads are named by their source, any characters: they travel in the body.
  api.put("/workspaces/:ws/triage/priority", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, priorityBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      const { thread, item } = body.value;
      const result = await w.markTriage(body.value);
      if (result.outcome === "gone") return c.json({ error: "unknown_triage_item" }, 404);
      if (result.outcome === "moved_on") return c.json({ error: "triage_item_changed" }, 409);
      return c.json({ thread, item, priority: result.priority });
    }),
  );

  // Answers at once. `triage.changed` tells when it ended, and the list what came of it.
  api.post("/workspaces/:ws/triage/suggestion", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, suggestionBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      try {
        await w.suggestions.start(body.value);
        return c.json({ started: true }, 202);
      } catch (err) {
        const gone = notThere(c, err);
        if (gone) return gone;
        if (err instanceof AiDisabledError) {
          return c.json({ error: "ai_disabled", detail: err.message }, 409);
        }
        if (err instanceof SuggestionBusyError) return c.json({ error: "suggestion_busy" }, 409);
        throw err;
      }
    }),
  );

  api.post("/workspaces/:ws/triage/suggestion/cancel", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, suggestionBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      return c.json({ cancelled: w.suggestions.cancel(body.value.item) });
    }),
  );

  // Where it goes is the item's to say, not the caller's. It is sent once approved in the inbox.
  api.post("/workspaces/:ws/triage/reply", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, replyBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      try {
        return c.json({ request: (await w.replyToTriage(body.value)).id }, 201);
      } catch (err) {
        const gone = notThere(c, err);
        if (gone) return gone;
        if (err instanceof ReplyWaitingError) {
          return c.json({ error: "reply_waiting", request: err.request }, 409);
        }
        if (err instanceof ReplyNotPossibleError) {
          return c.json({ error: "reply_not_possible", detail: err.message }, 409);
        }
        throw err;
      }
    }),
  );
}

/** The item the owner named is not the one that waits now. */
function notThere(c: Context, err: unknown): Response | null {
  if (err instanceof NoSuchTriageItemError) return c.json({ error: "unknown_triage_item" }, 404);
  if (err instanceof TriageItemChangedError) return c.json({ error: "triage_item_changed" }, 409);
  return null;
}

/** Next to the item's own ask and priority, never in their place. Nothing when none was asked for. */
function suggestionOf(state: SuggestionState | undefined) {
  if (state === undefined) return {};
  const { running, problem, made } = state;
  if (made === null) return { suggestion_run: { running, problem } };
  const { ask, reply, model, generated_at } = made.suggestion;
  return {
    suggestion: { ask, reply, reply_dropped: made.reply_dropped, model, generated_at },
    suggestion_run: { running, problem },
  };
}

type Hidden = "page" | "links" | "reply" | "found" | "also";
type TriageView = Omit<TriageItem, Hidden> & { also?: TriageView[] };

/**
 * Without what only the daemon needs: pages to compare, and where a reply goes.
 * What packs found is told by `reasons`.
 */
function viewOf<T extends TriageItem>(item: T): Omit<T, Hidden> & { also?: TriageView[] } {
  const { page: _, links: __, reply: ___, found: ____, also, ...shown } = item;
  return also === undefined ? shown : { ...shown, also: also.map((i) => viewOf(i)) };
}
