import type { HelperProcess } from "./helper-client.ts";

/**
 * A helper process for tests on every OS: answers come from a function, not
 * a real helper. Each platform's fake desk builds on it.
 */

export type ScriptedAnswer =
  | { readonly value: unknown }
  | { readonly error: string; readonly code?: string; readonly native?: number }
  | "hang";

/** Ready; or prints this and exits with that code before it is ready; or never says a word. */
export type ScriptedStart =
  | "ready"
  | "silent"
  | { readonly stderr?: string; readonly exitCode: number | null };

export class ScriptedHelperProcess implements HelperProcess {
  readonly #answer: (op: string, args: Record<string, unknown>) => ScriptedAnswer;
  readonly #onEnd: () => void;
  #out: (chunk: string) => void = () => {};
  #err: (chunk: string) => void = () => {};
  #exit: (code: number | null, error?: Error) => void = () => {};
  #alive = true;

  constructor(
    answer: (op: string, args: Record<string, unknown>) => ScriptedAnswer,
    start: ScriptedStart = "ready",
    /** When the process ends: a real OS frees what it held (hotkeys) then. */
    onEnd: () => void = () => {},
  ) {
    this.#answer = answer;
    this.#onEnd = onEnd;
    queueMicrotask(() => {
      if (start === "ready") {
        this.#out(`${JSON.stringify({ event: "ready", protocol: 1, pid: 42 })}\n`);
      } else if (start !== "silent") {
        if (start.stderr) this.#err(start.stderr);
        this.exit(start.exitCode);
      }
    });
  }

  get alive(): boolean {
    return this.#alive;
  }

  write(text: string): void {
    if (!this.#alive) return;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const request = JSON.parse(line) as { id: number; op: string } & Record<string, unknown>;
      const { id, op, ...args } = request;
      const reply = this.#answer(op, args);
      queueMicrotask(() => {
        if (!this.#alive || reply === "hang") return;
        this.#out(
          `${JSON.stringify("error" in reply ? { id, ok: false, ...reply } : { id, ok: true, value: reply.value })}\n`,
        );
      });
    }
  }

  onOutput(cb: (chunk: string) => void): void {
    this.#out = cb;
  }

  onErrorOutput(cb: (chunk: string) => void): void {
    this.#err = cb;
  }

  onExit(cb: (code: number | null, error?: Error) => void): void {
    this.#exit = cb;
  }

  kill(): void {
    this.exit(1);
  }

  /** A line the helper writes on its own: chatter, an event. */
  emit(line: string): void {
    if (this.#alive) this.#out(`${line}\n`);
  }

  exit(code: number | null): void {
    if (!this.#alive) return;
    this.#alive = false;
    this.#onEnd();
    queueMicrotask(() => this.#exit(code));
  }
}
