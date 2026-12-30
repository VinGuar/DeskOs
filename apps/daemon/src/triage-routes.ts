import { TRIAGE_PRIORITIES, type TriageItem } from "@deskos/core";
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
 * be done here: say that an item has the wrong priority. That stays in DeskOS.
 */
export function registerTriageRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/triage", (c) =>
    withWorkspace(c, async (w) => {
      const all = await w.triage.read();
      return c.json({
        items: all.slice(0, MAX_TRIAGE_ITEMS).map((i) => viewOf(i)),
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
}

type Hidden = "page" | "links" | "reply" | "also";
type TriageView = Omit<TriageItem, Hidden> & { also?: TriageView[] };

/** Without what only the daemon needs: pages to compare, and where a reply goes. */
function viewOf<T extends TriageItem>(item: T): Omit<T, Hidden> & { also?: TriageView[] } {
  const { page: _, links: __, reply: ___, also, ...shown } = item;
  return also === undefined ? shown : { ...shown, also: also.map((i) => viewOf(i)) };
}
