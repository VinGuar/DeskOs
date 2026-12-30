import { type Clock, systemClock } from "../clock.ts";

export interface AnswerInTimeOptions {
  /** Who is asked, for the error. */
  label: string;
  timeoutMs: number;
  /** Stops the wait, and tells the one who is asked. */
  signal?: AbortSignal;
  clock?: Clock;
}

/** Asks code that may hang. Rejects once the time is up, whether it listens to its signal or not. */
export async function answerInTime<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  { label, timeoutMs, signal, clock = systemClock }: AnswerInTimeOptions,
): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const timer = clock.setTimeout(stop, timeoutMs);
  try {
    const late = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error(`${label}: no answer in time`)),
        { once: true },
      );
    });
    return await Promise.race([ask(controller.signal), late]);
  } finally {
    timer.cancel();
    signal?.removeEventListener("abort", stop);
  }
}
