import type { TriageItem } from "@deskos/core";
import type { Context, Hono } from "hono";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

/** Most items one answer lists. `total` says how many there are. */
export const MAX_TRIAGE_ITEMS = 500;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/** What waits on the owner in a workspace (F4). To look at only. */
export function registerTriageRoutes(api: Hono, withWorkspace: WithWorkspace): void {
  api.get("/workspaces/:ws/triage", (c) =>
    withWorkspace(c, async (w) => {
      const all = await w.triage.read();
      return c.json({ items: all.slice(0, MAX_TRIAGE_ITEMS).map(viewOf), total: all.length });
    }),
  );
}

type TriageView = Omit<TriageItem, "page" | "links" | "reply" | "also"> & { also?: TriageView[] };

/** Without what only the daemon needs: pages to compare, and where a reply goes. */
function viewOf({ page: _, links: __, reply: ___, also, ...item }: TriageItem): TriageView {
  return also === undefined ? item : { ...item, also: also.map(viewOf) };
}
