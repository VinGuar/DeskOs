import type { Context, Hono } from "hono";
import { z } from "zod";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

/** Longest note body the UI gets. Longer ones come back cut, with `truncated`. */
export const MAX_NOTE_VIEW_CHARS = 200_000;

const noteQuery = z.union([
  z.object({ path: z.string().min(1).max(512) }).strict(),
  z.object({ id: z.string().min(1).max(128) }).strict(),
]);

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/**
 * Read-only note view (M2b-T04): what an Ask citation or an accepted
 * proposal opens. Looks the note up in the workspace's index first, so only
 * notes of this vault can be read, never other files under its folder.
 */
export function registerNoteRoutes(api: Hono, withWorkspace: WithWorkspace): void {
  api.get("/workspaces/:ws/notes/one", (c) =>
    withWorkspace(c, async (w) => {
      const q = noteQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "bad_request", detail: q.error.message }, 400);
      const indexed = "path" in q.data ? w.index.get(q.data.path) : w.index.getById(q.data.id);
      if (!indexed || indexed.status === "invalid") return c.json({ error: "unknown_note" }, 404);
      let read: Awaited<ReturnType<typeof w.vault.read>>;
      try {
        read = await w.vault.read(indexed.path);
      } catch {
        // Removed since it was indexed.
        return c.json({ error: "unknown_note" }, 404);
      }
      if (read.status === "invalid") return c.json({ error: "unknown_note" }, 404);
      const fields = read.status === "entity" ? read.frontmatter : read.data;
      const truncated = read.body.length > MAX_NOTE_VIEW_CHARS;
      return c.json({
        note: {
          path: indexed.path,
          ...(indexed.id === undefined ? {} : { id: indexed.id }),
          ...(indexed.type === undefined ? {} : { type: indexed.type }),
          title: indexed.title,
          fields,
          body: truncated ? read.body.slice(0, MAX_NOTE_VIEW_CHARS) : read.body,
          truncated,
        },
      });
    }),
  );
}
