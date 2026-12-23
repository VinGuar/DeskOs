import { checkActText, refuseRequest as refuse } from "@deskos/core";

export { refuse };

/** GitHub's limit for a comment or a description as remembered: its pages do not state one. */
export const MAX_TEXT_CHARS = 65_536;

/** The configured repository a request names, as written in the config. */
export function configured(name: string, repositories: readonly string[]): string {
  const lower = name.toLowerCase();
  const repository = repositories.find((r) => r.toLowerCase() === lower);
  if (repository === undefined) {
    throw refuse("that repository is not one of this connector's repositories");
  }
  return repository;
}

export function checkText(what: string, text: string, max = MAX_TEXT_CHARS): void {
  checkActText(what, text, max);
}
