import type { ActRequest } from "@deskos/core";
import { z } from "zod";
import { checkText, configured, refuse } from "./request.ts";

/** A comment on an issue or a pull request. Target: `owner/name#12`. Params: `text`, Markdown. */
export const COMMENT = "comment";

const TARGET = /^([^#]+)#([1-9]\d{0,9})$/;

const paramsSchema = z.object({ text: z.string() }).strict();

export interface Comment {
  /** As written in the config. */
  readonly repository: string;
  readonly number: number;
  readonly text: string;
}

/** Checks a request against the configured repositories. The text is never changed. */
export function readComment(req: ActRequest, repositories: readonly string[]): Comment {
  const match = TARGET.exec(req.target);
  if (!match) throw refuse("a comment needs a target like owner/name#12");
  const repository = configured(match[1] ?? "", repositories);
  const params = paramsSchema.safeParse(req.params);
  if (!params.success) throw refuse("a comment takes a text and nothing else");
  const { text } = params.data;
  if (text.trim() === "") throw refuse("the comment is empty");
  checkText("comment", text);
  return { repository, number: Number(match[2]), text };
}

export function commentTarget(comment: Comment): string {
  return `${comment.repository}#${comment.number}`;
}
