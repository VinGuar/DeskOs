import { CorruptSecretsError, SecretsLockedError } from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { OWNER, type WorkspaceRuntime } from "./workspace-runtime.ts";

/** Printable ASCII without spaces: what fits in a header, and what tokens are made of. */
const tokenBody = z
  .object({
    token: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[!-~]+$/),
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

function secretsFailed(c: Context, err: unknown): Response {
  if (err instanceof SecretsLockedError || err instanceof CorruptSecretsError) {
    return c.json({ error: "secrets_unavailable", detail: err.message }, 409);
  }
  throw err;
}

/**
 * Connectors under `/api/workspaces/:ws/`. A token goes in and never comes
 * out: no answer, log line, or audit entry holds it.
 */
export function registerConnectorRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/connectors", (c) =>
    withWorkspace(c, (w) =>
      c.json({ connectors: w.connectors.list(), problems: w.connectorProblems }),
    ),
  );

  api.put("/workspaces/:ws/connectors/:id/token", (c) =>
    withWorkspace(c, async (w) => {
      const id = c.req.param("id");
      if (!w.connectors.get(id)) return c.json({ error: "unknown_connector" }, 404);
      const body = await readBody(c, tokenBody);
      // A fixed text: the parser's own could quote part of the body.
      if (!body.ok) {
        return c.json(
          { error: "bad_request", detail: "token must be one word of plain text" },
          400,
        );
      }
      try {
        return c.json({ connector: await w.setConnectorToken(id, body.value.token, OWNER) });
      } catch (err) {
        return secretsFailed(c, err);
      }
    }),
  );

  api.delete("/workspaces/:ws/connectors/:id/token", (c) =>
    withWorkspace(c, async (w) => {
      const id = c.req.param("id");
      if (!w.connectors.get(id)) return c.json({ error: "unknown_connector" }, 404);
      try {
        return c.json({ connector: await w.setConnectorToken(id, null, OWNER) });
      } catch (err) {
        return secretsFailed(c, err);
      }
    }),
  );
}
