import {
  AiDisabledError,
  type AskHandle,
  ChatBusyError,
  ConversationFullError,
  InvalidQuestionError,
  MAX_QUESTION_CHARS,
  NoSuchConversationError,
} from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A little over the cap so the engine, not zod, says what was wrong after trimming. */
const askBody = z.object({ question: z.string().max(MAX_QUESTION_CHARS * 2) }).strict();
const emptyBody = z.object({}).strict();
const sourceQuery = z.object({ kind: z.string().min(1).max(60), id: z.string().min(1).max(512) });

type ReadBody = <S extends z.ZodType>(
  c: Context,
  schema: S,
) => Promise<{ ok: true; value: z.output<S> } | { ok: false; error: string }>;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/**
 * Ask routes (F13, M2b-T01) under `/api/workspaces/:ws/`. Asking returns at
 * once (202) with the ids; the answer streams as `chat.delta` events on the
 * workspace's WebSocket and ends with a `chat.message` event.
 */
export function registerChatRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/chat", (c) => withWorkspace(c, (w) => c.json(w.chat.status())));

  // Where a citation leads (F13 AC1). Ids can be note paths, so they travel in the query.
  api.get("/workspaces/:ws/chat/source", (c) =>
    withWorkspace(c, async (w) => {
      const q = sourceQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "bad_request", detail: q.error.message }, 400);
      const target = await w.chat.resolve(q.data.kind, q.data.id);
      if (!target) return c.json({ error: "unknown_source" }, 404);
      return c.json({ target });
    }),
  );

  api.get("/workspaces/:ws/chats", (c) =>
    withWorkspace(c, async (w) => c.json({ conversations: await w.chat.list() })),
  );

  api.post("/workspaces/:ws/chats", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, askBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      return asked(c, () => w.chat.ask({ question: body.value.question }));
    }),
  );

  api.get("/workspaces/:ws/chats/:id", (c) =>
    withChat(c, withWorkspace, async (w, id) => {
      const conversation = await w.chat.get(id);
      if (!conversation) return c.json({ error: "unknown_conversation" }, 404);
      return c.json({ conversation, answering: w.chat.answering(id) });
    }),
  );

  api.post("/workspaces/:ws/chats/:id/messages", (c) =>
    withChat(c, withWorkspace, async (w, id) => {
      const body = await readBody(c, askBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      return asked(c, () => w.chat.ask({ conversationId: id, question: body.value.question }));
    }),
  );

  api.post("/workspaces/:ws/chats/:id/cancel", (c) =>
    withChat(c, withWorkspace, async (w, id) => {
      const body = await readBody(c, emptyBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      if (!(await w.chat.get(id))) return c.json({ error: "unknown_conversation" }, 404);
      return c.json({ cancelled: w.chat.cancel(id) });
    }),
  );

  api.delete("/workspaces/:ws/chats/:id", (c) =>
    withChat(c, withWorkspace, async (w, id) => {
      if (!(await w.chat.delete(id))) return c.json({ error: "unknown_conversation" }, 404);
      return c.json({ deleted: true });
    }),
  );
}

async function asked(c: Context, ask: () => Promise<AskHandle>): Promise<Response> {
  try {
    const h = await ask();
    // The answer goes on in the background and is saved whatever happens.
    void h.done;
    return c.json(
      { conversation_id: h.conversation_id, question: h.question, answer_id: h.answer_id },
      202,
    );
  } catch (err) {
    if (err instanceof AiDisabledError) {
      return c.json({ error: "ai_disabled", detail: err.message }, 409);
    }
    if (err instanceof InvalidQuestionError) {
      return c.json({ error: "bad_request", detail: err.message }, 400);
    }
    if (err instanceof ChatBusyError) return c.json({ error: "chat_busy" }, 409);
    if (err instanceof ConversationFullError) {
      return c.json({ error: "conversation_full", detail: err.message }, 409);
    }
    if (err instanceof NoSuchConversationError) {
      return c.json({ error: "unknown_conversation" }, 404);
    }
    throw err;
  }
}

async function withChat(
  c: Context,
  withWorkspace: WithWorkspace,
  fn: (w: WorkspaceRuntime, id: string) => Promise<Response>,
): Promise<Response> {
  return withWorkspace(c, async (w) => {
    const id = c.req.param("id") ?? "";
    if (!CHAT_ID.test(id)) return c.json({ error: "unknown_conversation" }, 404);
    return fn(w, id);
  });
}
