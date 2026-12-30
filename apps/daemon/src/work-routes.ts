import { listWorkItems, readBrief } from "@deskos/core";
import type { Context, Hono } from "hono";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

/** Most work items one answer lists. `total` says how many there are. */
export const MAX_WORK_ITEMS = 500;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/** Read-only: the workspace's work items, and "where I left off" for one (F3). */
export function registerWorkRoutes(api: Hono, withWorkspace: WithWorkspace): void {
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
      return brief ? c.json({ brief }) : c.json({ error: "unknown_work_item" }, 404);
    }),
  );
}
