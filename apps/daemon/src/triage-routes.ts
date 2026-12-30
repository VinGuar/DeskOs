import type { TriageItem } from "@deskos/core";
import type { Context, Hono } from "hono";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

/** Most items one answer lists. `total` says how many there are. */
export const MAX_TRIAGE_ITEMS = 500;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/** What waits on the owner in a workspace (F4), the most pressing first. To look at only. */
export function registerTriageRoutes(api: Hono, withWorkspace: WithWorkspace): void {
  api.get("/workspaces/:ws/triage", (c) =>
    withWorkspace(c, async (w) => {
      const all = await w.triage.read();
      return c.json({
        items: all.slice(0, MAX_TRIAGE_ITEMS).map((i) => viewOf(i)),
        total: all.length,
      });
    }),
  );
}

type Hidden = "page" | "links" | "reply" | "also";
type TriageView = Omit<TriageItem, Hidden> & { also?: TriageView[] };

/** Without what only the daemon needs: pages to compare, and where a reply goes. */
function viewOf<T extends TriageItem>(item: T): Omit<T, Hidden> & { also?: TriageView[] } {
  const { page: _, links: __, reply: ___, also, ...shown } = item;
  return also === undefined ? shown : { ...shown, also: also.map((i) => viewOf(i)) };
}
