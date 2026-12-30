import type { ChatModel, ChatModelEvent, ChatModelRequest } from "./chat-model.ts";

export type ChatModelEnd = Extract<ChatModelEvent, { kind: "done" | "error" }>;

/**
 * One request whose answer is wanted whole. Never throws: a model that throws
 * or stops without an end has crashed, and an answer that came in after
 * `signal` was aborted is not wanted any more.
 */
export async function completeWhole(
  model: ChatModel,
  request: ChatModelRequest,
  signal: AbortSignal,
): Promise<ChatModelEnd> {
  const cancelled = { kind: "error", reason: "cancelled", message: "cancelled" } as const;
  if (signal.aborted) return cancelled;
  try {
    for await (const ev of model.complete(request, signal)) {
      if (ev.kind === "delta") continue;
      return signal.aborted ? cancelled : ev;
    }
  } catch (err) {
    if (signal.aborted) return cancelled;
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "error", reason: "crashed", message };
  }
  if (signal.aborted) return cancelled;
  return { kind: "error", reason: "crashed", message: "the model stopped without an answer" };
}
