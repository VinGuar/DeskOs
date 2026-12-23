import { GoogleFailure } from "./client.ts";

/** Google answered, with this HTTP status. */
export const answered = (err: unknown, status: number): boolean =>
  err instanceof GoogleFailure && err.httpStatus === status;

/** What follows `done`. All of it when `done` is not there. */
export const after = (ids: readonly string[], done: string | undefined): readonly string[] =>
  done === undefined ? ids : ids.slice(ids.indexOf(done) + 1);
