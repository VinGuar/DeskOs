import type { ChatFailure, ChatModel, ChatModelEvent, ChatModelRequest } from "@deskos/core";

/** How the fake answers one request. */
export interface FakeChatScript {
  /** Pieces of the answer, sent in order. */
  deltas?: string[];
  /** Waited for after the deltas, before the end. Use it to hold an answer open. */
  waitFor?: Promise<unknown>;
  /**
   * How the stream ends. Default `done` with the deltas joined.
   * `hang`: never ends until aborted. `throw`: the iterator throws.
   * `none`: ends with no terminal event (a broken model).
   */
  end?:
    | { kind: "done"; text?: string; model?: string | null; cost_usd?: number | null }
    | { kind: "error"; reason: ChatFailure; message?: string }
    | "hang"
    | "throw"
    | "none";
}

export type FakeChatResponder = (req: ChatModelRequest) => FakeChatScript | string;

/**
 * A scriptable ChatModel for tests. Records every request, so a test can
 * assert that no call was made (F13 AC4). Default answer: echoes the question.
 */
export class FakeChatModel implements ChatModel {
  readonly label = "Fake model";
  readonly calls: ChatModelRequest[] = [];
  readonly #queue: (FakeChatScript | string)[] = [];
  readonly #respond: FakeChatResponder;

  constructor(respond?: FakeChatResponder) {
    this.#respond = respond ?? ((req) => `You asked: ${req.messages.at(-1)?.content ?? ""}`);
  }

  /** The next request gets this script; later ones fall back to the responder. */
  enqueue(...scripts: (FakeChatScript | string)[]): this {
    this.#queue.push(...scripts);
    return this;
  }

  complete(request: ChatModelRequest, signal: AbortSignal): AsyncIterable<ChatModelEvent> {
    this.calls.push(structuredClone(request));
    const next = this.#queue.shift() ?? this.#respond(request);
    const script: FakeChatScript = typeof next === "string" ? { deltas: splitWords(next) } : next;
    return run(script, signal);
  }
}

async function* run(script: FakeChatScript, signal: AbortSignal): AsyncGenerator<ChatModelEvent> {
  const cancelled: ChatModelEvent = { kind: "error", reason: "cancelled", message: "cancelled" };
  let text = "";
  for (const d of script.deltas ?? []) {
    if (signal.aborted) {
      yield cancelled;
      return;
    }
    text += d;
    yield { kind: "delta", text: d };
    await Promise.resolve();
  }
  if (script.waitFor) await Promise.race([script.waitFor, aborted(signal)]);
  if (signal.aborted) {
    yield cancelled;
    return;
  }
  const end = script.end ?? { kind: "done" };
  if (end === "hang") {
    await aborted(signal);
    yield cancelled;
    return;
  }
  if (end === "throw") throw new Error("fake chat model failed");
  if (end === "none") return;
  if (end.kind === "error") {
    yield { kind: "error", reason: end.reason, message: end.message ?? end.reason };
    return;
  }
  yield {
    kind: "done",
    text: end.text ?? text,
    model: end.model === undefined ? "fake-model" : end.model,
    cost_usd: end.cost_usd === undefined ? 0.001 : end.cost_usd,
    tokens: { input: 10, output: 5 },
  };
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

/** Splits text into word pieces that join back to it exactly. */
function splitWords(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}
