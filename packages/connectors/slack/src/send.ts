import { type ActRequest, checkActText, refuseRequest } from "@deskos/core";
import { z } from "zod";
import { escapeText } from "./endpoints.ts";
import { conversationId, slackTime } from "./schemas.ts";

/**
 * A message as the owner. Target: a conversation's id (`C0123`), or with the
 * time of a message (`C0123:1700000000.000100`) a reply in the thread that
 * message began. Params: `text`.
 */
export const MESSAGE = "message";

/** What this connector can do once the owner turns it on, for `act_types` in the config. */
export const SLACK_ACT_TYPES = [MESSAGE] as const;

/** Slack may split a longer text into several messages. */
export const MAX_MESSAGE_CHARS = 4000;

const paramsSchema = z.object({ text: z.string() }).strict();

export interface MessageToSend {
  readonly chat: string;
  /** The message to answer in its thread. */
  readonly thread?: string;
  readonly text: string;
}

/** Checks the form of a request. Whether the conversation is one of this connector's comes after. */
export function readMessage(req: ActRequest): MessageToSend {
  if (req.type !== MESSAGE) {
    throw refuseRequest(
      `Slack drafts can only be of type ${MESSAGE}, not ${JSON.stringify(req.type)}`,
    );
  }
  const [chat = "", thread, ...rest] = req.target.split(":");
  if (
    rest.length > 0 ||
    !conversationId.safeParse(chat).success ||
    (thread !== undefined && !slackTime.safeParse(thread).success)
  ) {
    throw refuseRequest("a message needs a conversation's id as target, like C0123ABC");
  }
  const params = paramsSchema.safeParse(req.params);
  if (!params.success) throw refuseRequest("a message takes a text and nothing else");
  const { text } = params.data;
  if (text.trim() === "") throw refuseRequest("the message is empty");
  checkActText("message", text, MAX_MESSAGE_CHARS);
  if (escapeText(text).length > MAX_MESSAGE_CHARS) {
    throw refuseRequest(
      `the message is longer than ${MAX_MESSAGE_CHARS} characters: &, <, and > count as 4 or 5`,
    );
  }
  return { chat, ...(thread === undefined ? {} : { thread }), text };
}

/** Where a message would go, in words the owner knows. */
export interface Destination {
  /** `#plans`, or the people in a direct conversation. */
  readonly name: string;
  /** The message a reply answers. Another person's words. */
  readonly answers?: { readonly from: string; readonly text: string };
}

export function messagePreview({ text }: MessageToSend, { name, answers }: Destination): string {
  if (answers === undefined) return `Message in Slack to ${name}:\n\n${text}`;
  const quote = answers.text === "" ? "" : `: "${answers.text}"`;
  return `Reply in Slack, in ${name}, to ${answers.from}${quote}\n\nYour reply:\n\n${text}`;
}
