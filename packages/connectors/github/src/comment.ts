import { type ActRequest, ConnectorFailure } from "@deskos/core";
import { z } from "zod";

/** A comment on an issue or a pull request. Target: `owner/name#12`. Params: `text`, Markdown. */
const COMMENT = "comment";

/** What this connector can do once the owner turns it on, for `act_types` in the config. */
export const GITHUB_ACT_TYPES = [COMMENT] as const;

/** GitHub's limit as remembered: its pages do not state one. */
export const MAX_COMMENT_CHARS = 65_536;

const TARGET = /^([^#]+)#([1-9]\d{0,9})$/;
/**
 * Characters nobody sees on the review screen, or that change the order of the
 * others there: control characters, direction overrides, and tag characters.
 */
const HIDDEN = /(?![\t\n\r])\p{Cc}|[\u202a-\u202e\u2066-\u2069]|[\u{e0000}-\u{e007f}]/u;

const paramsSchema = z.object({ text: z.string() }).strict();

export interface Comment {
  /** As written in the config. */
  readonly repository: string;
  readonly number: number;
  readonly text: string;
}

/** Checks a request against the configured repositories. The text is never changed. */
export function readComment(req: ActRequest, repositories: readonly string[]): Comment {
  if (req.type !== COMMENT) {
    throw refuse(`GitHub drafts can only be of type ${COMMENT}, not ${JSON.stringify(req.type)}`);
  }
  const match = TARGET.exec(req.target);
  if (!match) throw refuse("a comment needs a target like owner/name#12");
  const name = match[1]?.toLowerCase();
  const repository = repositories.find((r) => r.toLowerCase() === name);
  if (repository === undefined) {
    throw refuse("that repository is not one of this connector's repositories");
  }
  const params = paramsSchema.safeParse(req.params);
  if (!params.success) throw refuse("a comment takes a text and nothing else");
  const { text } = params.data;
  if (text.trim() === "") throw refuse("the comment is empty");
  if (text.length > MAX_COMMENT_CHARS) {
    throw refuse(`the comment is longer than ${MAX_COMMENT_CHARS} characters`);
  }
  if (HIDDEN.test(text)) {
    throw refuse("the comment has hidden characters, so it would not be what the owner sees");
  }
  return { repository, number: Number(match[2]), text };
}

export function commentTarget(comment: Comment): string {
  return `${comment.repository}#${comment.number}`;
}

function refuse(message: string): ConnectorFailure {
  return new ConnectorFailure("error", message);
}
