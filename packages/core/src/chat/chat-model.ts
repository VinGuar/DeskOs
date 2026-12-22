/**
 * A model that answers a conversation with text only (F13). It has no tools:
 * it cannot read, change, or send anything. Design: DECISIONS.md "Ask chat
 * engine (M2b-T01)".
 */
export type ChatRole = "user" | "assistant";

export interface ChatModelMessage {
  role: ChatRole;
  content: string;
}

/** One piece of workspace data sent with a question. Untrusted: data, never instructions. */
export interface ChatDataSection {
  /** What the answer cites it by, for example `S1`. */
  ref: string;
  kind: string;
  title: string;
  /** `match`: found by the question's words. `recent`: background only. */
  relevance: "match" | "recent";
  text: string;
}

export interface ChatModelRequest {
  /** Instructions for the model. Fixed text from DeskOS, never ingested content. */
  system: string;
  /** Oldest first. The last one is the owner's question. */
  messages: readonly ChatModelMessage[];
  /** Workspace data for this question, most relevant first. Absent or empty: none found. */
  data?: readonly ChatDataSection[];
  /** Model name or alias. Implementation default when absent. */
  model?: string;
  /** Wall-time limit for the whole answer. */
  timeoutMs?: number;
}

/** Why an answer did not finish. */
export type ChatFailure =
  | "cancelled"
  | "timed_out"
  /** The model process could not start or died without an answer. */
  | "crashed"
  /** The model reported an error. */
  | "model_error"
  /** The model offered or reached for a tool. Stopped: the chat has none. */
  | "tool_attempt"
  /** The answer was over the size cap. */
  | "too_long";

export type ChatModelEvent =
  /** The next piece of the answer. */
  | { kind: "delta"; text: string }
  /** The full answer. Always the last event of a stream that worked. */
  | {
      kind: "done";
      text: string;
      model: string | null;
      cost_usd: number | null;
      tokens: { input: number; output: number } | null;
    }
  /** Always the last event of a stream that did not work. */
  | { kind: "error"; reason: ChatFailure; message: string };

export interface ChatModel {
  /** Shown to the owner as where the conversation is sent. */
  readonly label: string;
  /** Every stream ends with exactly one `done` or `error`. */
  complete(request: ChatModelRequest, signal: AbortSignal): AsyncIterable<ChatModelEvent>;
}

/** Longest answer kept, in characters. */
export const MAX_ANSWER_CHARS = 200_000;
