import { CorruptSecretsError, SecretsLockedError } from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { SignInError } from "./sign-ins.ts";
import { OWNER, type WorkspaceRuntime } from "./workspace-runtime.ts";

/** Printable ASCII without spaces: what fits in a header, and what tokens are made of. */
const secretText = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
const tokenBody = z.object({ token: secretText }).strict();
const clientSecretBody = z.object({ client_secret: secretText }).strict();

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
 * Connectors under `/api/workspaces/:ws/`. Tokens and client secrets go in and
 * never come out: no answer, log line, or audit entry holds one.
 */
export function registerConnectorRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/connectors", (c) =>
    withWorkspace(c, (w) =>
      c.json({
        connectors: w.connectors
          .list()
          .map((info) => ({ ...info, auth: w.signIns.has(info.id) ? "sign_in" : "token" })),
        problems: w.connectorProblems,
      }),
    ),
  );

  /** Finds the connector, checks that it connects this way, and answers for sealed values that do not open. */
  const route =
    (
      auth: "token" | "sign_in",
      fn: (c: Context, w: WorkspaceRuntime, id: string) => Promise<Response>,
    ) =>
    (c: Context) =>
      withWorkspace(c, async (w) => {
        const id = c.req.param("id") ?? "";
        if (!w.connectors.get(id)) return c.json({ error: "unknown_connector" }, 404);
        if (w.signIns.has(id) !== (auth === "sign_in")) {
          const detail =
            auth === "token"
              ? "this connector signs in through the browser"
              : "this connector takes a token";
          return c.json({ error: "wrong_auth", detail }, 409);
        }
        try {
          return await fn(c, w, id);
        } catch (err) {
          if (err instanceof SignInError) {
            return c.json({ error: "sign_in_failed", detail: err.message }, 409);
          }
          return secretsFailed(c, err);
        }
      });
  // A fixed text: the parser's own could quote part of the body.
  const badSecret = (c: Context, field: string) =>
    c.json({ error: "bad_request", detail: `${field} must be one word of plain text` }, 400);

  const tokenPath = "/workspaces/:ws/connectors/:id/token";
  api.put(
    tokenPath,
    route("token", async (c, w, id) => {
      const body = await readBody(c, tokenBody);
      if (!body.ok) return badSecret(c, "token");
      return c.json({ connector: await w.setConnectorToken(id, body.value.token, OWNER) });
    }),
  );
  api.delete(
    tokenPath,
    route("token", async (c, w, id) =>
      c.json({ connector: await w.setConnectorToken(id, null, OWNER) }),
    ),
  );

  api.put(
    "/workspaces/:ws/connectors/:id/client-secret",
    route("sign_in", async (c, w, id) => {
      const body = await readBody(c, clientSecretBody);
      if (!body.ok) return badSecret(c, "client_secret");
      await w.signIns.setClientSecret(id, body.value.client_secret, OWNER);
      return c.json({ sign_in: await w.signIns.status(id) });
    }),
  );

  const signInPath = "/workspaces/:ws/connectors/:id/sign-in";
  api.post(
    signInPath,
    route("sign_in", async (c, w, id) => c.json(await w.signIns.start(id, OWNER))),
  );
  api.get(
    signInPath,
    route("sign_in", async (c, w, id) =>
      c.json({ sign_in: await w.signIns.status(id), connector: w.connectors.get(id) }),
    ),
  );
  api.delete(
    signInPath,
    route("sign_in", async (c, w, id) => {
      const detail = await w.signIns.signOut(id, OWNER);
      return c.json({ connector: w.connectors.get(id), detail });
    }),
  );
}
