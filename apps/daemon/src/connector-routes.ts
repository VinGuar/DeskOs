import { type PasteConnector, PasteError, pasteInputSchema } from "@deskos/connector-paste";
import { CorruptSecretsError, SecretsLockedError } from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { type ConnectorAuth, connectorLabel } from "./connectors.ts";
import { serverValuesSchema } from "./server-values.ts";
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

const envBody = z.object({ env: serverValuesSchema }).strict();

const HOW: Record<ConnectorAuth, string> = {
  token: "this connector takes a token",
  address: "this connector takes a secret address",
  sign_in: "this connector signs in through the browser",
  env: "this connector takes the values its server needs",
  none: "this connector needs no token and no sign-in",
};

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
 * Connectors under `/api/workspaces/:ws/`. Tokens, addresses, client secrets, and values
 * for servers go in and never come out: no answer, log line, or audit entry holds one.
 */
export function registerConnectorRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/connectors", (c) =>
    withWorkspace(c, async (w) =>
      c.json({
        connectors: await Promise.all(
          w.connectors.list().map(async (info) => ({
            ...info,
            label: connectorLabel(info),
            auth: w.connectorAuth.get(info.id),
            ...(await w.connectorStored(info.id)),
            sync: await w.syncStatus(info.id),
          })),
        ),
        problems: w.connectorProblems,
      }),
    ),
  );

  /** Finds the connector, checks that it connects this way, and answers for sealed values that do not open. */
  const route =
    (
      accepts: readonly ConnectorAuth[],
      fn: (c: Context, w: WorkspaceRuntime, id: string) => Promise<Response>,
    ) =>
    (c: Context) =>
      withWorkspace(c, async (w) => {
        const id = c.req.param("id") ?? "";
        if (!w.connectors.get(id)) return c.json({ error: "unknown_connector" }, 404);
        const auth = w.connectorAuth.get(id) ?? "token";
        if (!accepts.includes(auth)) return c.json({ error: "wrong_auth", detail: HOW[auth] }, 409);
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

  /** Asks the source how the connector is. Works for every connector. */
  api.post("/workspaces/:ws/connectors/:id/check", (c) =>
    withWorkspace(c, async (w) => {
      const connector = await w.checkConnector(c.req.param("id") ?? "");
      return connector ? c.json({ connector }) : c.json({ error: "unknown_connector" }, 404);
    }),
  );

  /** Starts a sync and does not wait for it: the bus says when it ends. */
  api.post("/workspaces/:ws/connectors/:id/sync", (c) =>
    withWorkspace(c, async (w) => {
      const id = c.req.param("id") ?? "";
      if (!w.connectors.get(id)) return c.json({ error: "unknown_connector" }, 404);
      if (w.paused) return c.json({ error: "paused", detail: "automation is paused" }, 409);
      if (!(await w.syncNow(id))) {
        return c.json({ error: "not_read", detail: "this connector is not read" }, 409);
      }
      return c.json({ started: true }, 202);
    }),
  );

  /** What the owner pasted. The list shows beginnings only. */
  const pasteRoute =
    (
      fn: (
        c: Context,
        w: WorkspaceRuntime,
        id: string,
        pastes: PasteConnector,
      ) => Promise<Response>,
    ) =>
    (c: Context) =>
      withWorkspace(c, async (w) => {
        const id = c.req.param("id") ?? "";
        const pastes = w.pastes.get(id);
        if (pastes) return fn(c, w, id, pastes);
        if (!w.connectors.get(id)) return c.json({ error: "unknown_connector" }, 404);
        return c.json({ error: "no_pastes", detail: "nothing can be pasted here" }, 409);
      });
  const pastesPath = "/workspaces/:ws/connectors/:id/pastes";
  api.get(
    pastesPath,
    pasteRoute(async (c, _w, _id, pastes) => c.json({ pastes: await pastes.list() })),
  );
  api.post(
    pastesPath,
    pasteRoute(async (c, w, id) => {
      if (!w.connectors.get(id)?.config.enabled) {
        return c.json({ error: "disabled", detail: "this connector is turned off" }, 409);
      }
      const body = await readBody(c, pasteInputSchema);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      try {
        const added = await w.addPaste(id, body.value, OWNER);
        return c.json({ paste: added?.paste, is_new: added?.isNew }, added?.isNew ? 201 : 200);
      } catch (err) {
        if (!(err instanceof PasteError)) throw err;
        return c.json({ error: "bad_paste", detail: err.message }, 400);
      }
    }),
  );
  api.delete(
    `${pastesPath}/:paste`,
    pasteRoute(async (c, w, id) =>
      (await w.removePaste(id, c.req.param("paste") ?? "", OWNER))
        ? c.json({ removed: true })
        : c.json({ error: "unknown_paste" }, 404),
    ),
  );

  // An address is a secret like a token: whoever has it can read the calendar.
  const pasted = ["token", "address"] as const;
  const signsIn = ["sign_in"] as const;
  const tokenPath = "/workspaces/:ws/connectors/:id/token";
  api.put(
    tokenPath,
    route(pasted, async (c, w, id) => {
      const body = await readBody(c, tokenBody);
      if (!body.ok) return badSecret(c, w.connectorAuth.get(id) ?? "token");
      return c.json({ connector: await w.setConnectorToken(id, body.value.token, OWNER) });
    }),
  );
  api.delete(
    tokenPath,
    route(pasted, async (c, w, id) =>
      c.json({ connector: await w.setConnectorToken(id, null, OWNER) }),
    ),
  );

  api.put(
    "/workspaces/:ws/connectors/:id/client-secret",
    route(signsIn, async (c, w, id) => {
      if (!w.signIns.takesClientSecret(id)) {
        const detail = "this connector signs in without a client secret";
        return c.json({ error: "no_client_secret", detail }, 409);
      }
      const body = await readBody(c, clientSecretBody);
      if (!body.ok) return badSecret(c, "client_secret");
      await w.signIns.setClientSecret(id, body.value.client_secret, OWNER);
      return c.json({ sign_in: await w.signIns.status(id) });
    }),
  );

  /** What a connector's server is given. Answers say which names have a value, never the value. */
  const takesValues = ["env"] as const;
  const envPath = "/workspaces/:ws/connectors/:id/env";
  api.get(
    envPath,
    route(takesValues, async (c, w, id) =>
      c.json({ env: await w.servers.get(id)?.values.status() }),
    ),
  );
  api.put(
    envPath,
    route(takesValues, async (c, w, id) => {
      const body = await readBody(c, envBody);
      const names = w.servers.get(id)?.values.names ?? [];
      const given = body.ok ? Object.keys(body.value.env) : [];
      // Nothing given would store an empty secret, and look connected.
      if (!body.ok || given.length === 0 || given.some((name) => !names.includes(name))) {
        const detail = `env must give one line of text for each of: ${names.join(", ")}`;
        return c.json({ error: "bad_request", detail }, 400);
      }
      return c.json({ connector: await w.setServerValues(id, body.value.env, OWNER) });
    }),
  );
  api.delete(
    envPath,
    route(takesValues, async (c, w, id) =>
      c.json({ connector: await w.setServerValues(id, null, OWNER) }),
    ),
  );

  const signInPath = "/workspaces/:ws/connectors/:id/sign-in";
  api.post(
    signInPath,
    route(signsIn, async (c, w, id) => c.json(await w.signIns.start(id, OWNER))),
  );
  api.get(
    signInPath,
    route(signsIn, async (c, w, id) =>
      c.json({ sign_in: await w.signIns.status(id), connector: w.connectors.get(id) }),
    ),
  );
  api.delete(
    signInPath,
    route(signsIn, async (c, w, id) => {
      const detail = await w.signIns.signOut(id, OWNER);
      return c.json({ connector: w.connectors.get(id), detail });
    }),
  );
}
