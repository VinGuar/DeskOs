import { ConnectorFailure } from "./connector.ts";

/**
 * Characters nobody sees on the review screen, or that change the order of the
 * others there: control characters, direction overrides, and tag characters.
 */
export const HIDDEN_CHARACTERS =
  /(?![\t\n\r])\p{Cc}|[\u202a-\u202e\u2066-\u2069]|[\u{e0000}-\u{e007f}]/u;

/** A draft or act that does not fit its connector. Promises that nothing was sent. */
export function refuseRequest(message: string): ConnectorFailure {
  return new ConnectorFailure("error", message);
}

/** Refuses text the owner could not have reviewed as it will be sent. `what` names it. */
export function checkActText(what: string, text: string, max: number): void {
  if (text.length > max) throw refuseRequest(`the ${what} is longer than ${max} characters`);
  if (HIDDEN_CHARACTERS.test(text)) {
    throw refuseRequest(
      `the ${what} has hidden characters, so it would not be what the owner sees`,
    );
  }
}
