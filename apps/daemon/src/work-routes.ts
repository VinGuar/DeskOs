import {
  AiDisabledError,
  listWorkItems,
  NoSuchWorkItemError,
  readBrief,
  SummaryBusyError,
} from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { DeskModes } from "./desk-modes.ts";
import { MODE_ID, modeRefusal } from "./mode-routes.ts";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

/** Most work items one answer lists. `total` says how many there are. */
export const MAX_WORK_ITEMS = 500;

const summaryBody = z.object({ id: z.string().min(1) }).strict();
const modeBody = z.object({ id: z.string().min(1), mode: z.string().nullable() }).strict();

type ReadBody = <S extends z.ZodType>(
  c: Context,
  schema: S,
) => Promise<{ ok: true; value: z.output<S> } | { ok: false; error: string }>;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/**
 * The workspace's work items, and "where I left off" for one (F3). What
 * can be done here: ask for a summary of one, and choose the mode that belongs
 * to it.
 */
export function registerWorkRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
  modes: DeskModes,
): void {
  api.get("/workspaces/:ws/work-items", (c) =>
    withWorkspace(c, (w) => {
      const all = listWorkItems(w.index);
      return c.json({ work_items: all.slice(0, MAX_WORK_ITEMS), total: all.length });
    }),
  );

  // Ids can be anything somebody typed into a note, so they travel in the query.
  api.get("/workspaces/:ws/work-items/brief", (c) =>
    withWorkspace(c, (w) => {
      const id = c.req.query("id");
      if (!id) return c.json({ error: "bad_request", detail: "id is missing" }, 400);
      const brief = readBrief(w.index, id);
      if (!brief) return c.json({ error: "unknown_work_item" }, 404);
      return c.json({ brief, summary_run: w.summaries.status(id) });
    }),
  );

  // Answers at once. `work_item.changed` tells when it ended, and the brief what came of it.
  api.post("/workspaces/:ws/work-items/summary", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, summaryBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      try {
        await w.summaries.start(body.value.id);
        return c.json({ started: true }, 202);
      } catch (err) {
        if (err instanceof AiDisabledError) {
          return c.json({ error: "ai_disabled", detail: err.message }, 409);
        }
        if (err instanceof SummaryBusyError) return c.json({ error: "summary_busy" }, 409);
        if (err instanceof NoSuchWorkItemError) {
          return c.json({ error: "unknown_work_item" }, 404);
        }
        throw err;
      }
    }),
  );

  api.post("/workspaces/:ws/work-items/summary/cancel", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, summaryBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      return c.json({ cancelled: w.summaries.cancel(body.value.id) });
    }),
  );

  api.put("/workspaces/:ws/work-items/mode", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, modeBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      const { id, mode } = body.value;
      if (mode !== null) {
        try {
          if (!MODE_ID.test(mode) || !(await modes.find(w, mode))) {
            return c.json({ error: "unknown_mode" }, 404);
          }
        } catch (err) {
          return modeRefusal(c, err);
        }
      }
      return (await w.setWorkItemMode(id, mode))
        ? c.json({ id, mode })
        : c.json({ error: "unknown_work_item" }, 404);
    }),
  );
}
