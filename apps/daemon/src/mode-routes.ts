import { CorruptRecordError, ModeConflictError, modeSchema, UnknownModeError } from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ConfigModeError, type DeskModes } from "./desk-modes.ts";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

export const MODE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The mode is checked by the store, so zod's message reaches the UI as `detail`. */
const saveBody = z
  .object({ mode: z.unknown(), replaces: z.string().regex(MODE_ID).optional() })
  .strict();
const captureBody = z
  .object({ id: z.string().regex(MODE_ID), name: z.string().trim().min(1).max(100).optional() })
  .strict();
const orderBody = z.object({ ids: z.array(z.string().regex(MODE_ID)).max(200) }).strict();
const emptyBody = z.object({}).strict();

type ReadBody = <S extends z.ZodType>(
  c: Context,
  schema: S,
) => Promise<{ ok: true; value: z.output<S> } | { ok: false; error: string }>;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/** What a failed look at the modes, or change to them, answers. */
export function modeRefusal(c: Context, err: unknown): Response {
  if (err instanceof ModeConflictError)
    return c.json({ error: err.code, detail: err.message }, 409);
  if (err instanceof ConfigModeError)
    return c.json({ error: "config_mode", detail: err.message }, 409);
  if (err instanceof UnknownModeError)
    return c.json({ error: "unknown_mode", detail: err.message }, 404);
  if (err instanceof z.ZodError)
    return c.json({ error: "invalid_mode", detail: z.prettifyError(err) }, 400);
  if (err instanceof CorruptRecordError) {
    return c.json({ error: "modes_unreadable", detail: ".deskos/modes.json is not valid" }, 500);
  }
  throw err;
}

/**
 * Modes (F2, M3-T06) under `/api/workspaces/:ws/`. Activation answers with
 * what happened to every placement; "not supported on this OS" is a normal
 * answer (F2 AC3), never an error status.
 */
export function registerModeRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
  modes: DeskModes,
): void {
  api.get("/workspaces/:ws/modes", (c) =>
    withWorkspace(c, async (w) => {
      try {
        return c.json({ modes: await modes.list(w), desk: modes.desk() });
      } catch (err) {
        return modeRefusal(c, err);
      }
    }),
  );

  api.post("/workspaces/:ws/modes", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, saveBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      const parsed = modeSchema.safeParse(body.value.mode);
      if (!parsed.success) {
        return c.json({ error: "invalid_mode", detail: z.prettifyError(parsed.error) }, 400);
      }
      try {
        const mode = await modes.save(w, parsed.data, body.value.replaces);
        return c.json({ mode }, body.value.replaces === undefined ? 201 : 200);
      } catch (err) {
        return modeRefusal(c, err);
      }
    }),
  );

  api.put("/workspaces/:ws/modes/order", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, orderBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      try {
        return c.json({ modes: await modes.reorder(w, body.value.ids) });
      } catch (err) {
        return modeRefusal(c, err);
      }
    }),
  );

  api.post("/workspaces/:ws/modes/capture", (c) =>
    withWorkspace(c, async () => {
      const body = await readBody(c, captureBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      return c.json({ capture: await modes.capture(body.value.id, body.value.name) });
    }),
  );

  api.delete("/workspaces/:ws/modes/:id", (c) =>
    withWorkspace(c, async (w) => {
      const id = c.req.param("id");
      if (!MODE_ID.test(id)) return c.json({ error: "unknown_mode" }, 404);
      try {
        if (!(await modes.remove(w, id))) return c.json({ error: "unknown_mode" }, 404);
        return c.json({ deleted: id });
      } catch (err) {
        return modeRefusal(c, err);
      }
    }),
  );

  api.post("/workspaces/:ws/modes/:id/activate", (c) =>
    withWorkspace(c, async (w) => {
      const id = c.req.param("id");
      const body = await readBody(c, emptyBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      if (!MODE_ID.test(id)) return c.json({ error: "unknown_mode" }, 404);
      try {
        const result = await modes.activate(w, id, "ui");
        if (!result) return c.json({ error: "unknown_mode" }, 404);
        return c.json({ result });
      } catch (err) {
        return modeRefusal(c, err);
      }
    }),
  );
}
