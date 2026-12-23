import { ConnectorFailure } from "@deskos/core";

/**
 * Characters nobody sees on the review screen, or that change the order of the
 * others there: control characters, direction overrides, and tag characters.
 */
export const HIDDEN = /(?![\t\n\r])\p{Cc}|[\u202a-\u202e\u2066-\u2069]|[\u{e0000}-\u{e007f}]/u;

/** GitHub's limit for a comment or a description as remembered: its pages do not state one. */
export const MAX_TEXT_CHARS = 65_536;

export function refuse(message: string): ConnectorFailure {
  return new ConnectorFailure("error", message);
}

/** The configured repository a request names, as written in the config. */
export function configured(name: string, repositories: readonly string[]): string {
  const lower = name.toLowerCase();
  const repository = repositories.find((r) => r.toLowerCase() === lower);
  if (repository === undefined) {
    throw refuse("that repository is not one of this connector's repositories");
  }
  return repository;
}

/** Refuses text the owner could not have reviewed as it will be sent. `what` names it. */
export function checkText(what: string, text: string, max = MAX_TEXT_CHARS): void {
  if (text.length > max) throw refuse(`the ${what} is longer than ${max} characters`);
  if (HIDDEN.test(text)) {
    throw refuse(`the ${what} has hidden characters, so it would not be what the owner sees`);
  }
}
