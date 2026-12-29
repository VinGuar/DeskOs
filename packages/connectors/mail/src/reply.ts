import { type ActRequest, checkActText, cutText, refuseRequest, shortLine } from "@deskos/core";
import { z } from "zod";
import { isPlainAddress } from "./compose.ts";
import type { MailMessage, MailPerson } from "./message.ts";

/**
 * An answer by email, as the owner, to whoever wrote a message. Target: the
 * message's id. Params: `text`. A draft adds `to`, the addresses it goes to,
 * so the approval names them. The rules are the same for every mail service.
 */
export const REPLY = "reply";

export const MAX_REPLY_CHARS = 20_000;
const MAX_RECIPIENTS = 10;
/** How much of the message a reply answers, and of a name, is shown to the owner. */
const MAX_QUOTE = 300;
const MAX_NAME = 100;
/** Not something to answer: deleted, junk, unsent, or the owner's own words. */
export const NOT_ANSWERED: readonly string[] = ["TRASH", "SPAM", "DRAFT", "CHAT", "SENT"];

const paramsSchema = z
  .object({ text: z.string(), to: z.array(z.string()).min(1).optional() })
  .strict();

export interface ReplyToSend {
  /** The message to answer. */
  readonly id: string;
  readonly text: string;
  /** The addresses the owner was shown. */
  readonly to?: readonly string[] | undefined;
}

/** Checks the form of a request. Whether the message is there to answer comes after. */
export function readReply(
  req: ActRequest,
  mailbox: { name: string; isId: (target: string) => boolean },
): ReplyToSend {
  if (req.type !== REPLY) {
    throw refuseRequest(
      `${mailbox.name} drafts can only be of type ${REPLY}, not ${JSON.stringify(req.type)}`,
    );
  }
  if (!mailbox.isId(req.target)) {
    throw refuseRequest("a reply needs the id of the message it answers as target");
  }
  const params = paramsSchema.safeParse(req.params);
  if (!params.success) throw refuseRequest("a reply takes a text and nothing else");
  const { text, to } = params.data;
  if (text.trim() === "") throw refuseRequest("the reply is empty");
  checkActText("reply", text, MAX_REPLY_CHARS);
  return { id: req.target, text, to };
}

/** Everything around the text, worked out from the message it answers. */
export interface Envelope {
  /** The owner's address, where the service tells it. */
  readonly from?: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly answers: MailMessage;
}

/** Where answers to a message go. */
function answerTo(answers: Pick<MailMessage, "reply_to" | "from">): string[] {
  const people = answers.reply_to ?? (answers.from ? [answers.from] : []);
  return [...new Set(people.map((p) => p.email))];
}

/**
 * Why a message cannot be answered, whoever the owner is, or null if it can.
 * Ask offers a reply only to messages this lets through.
 */
export function whyNotAnswered(
  answers: Pick<MailMessage, "labels" | "reply_to" | "from"> | null,
): string | null {
  if (answers === null || answers.labels.some((l) => NOT_ANSWERED.includes(l))) {
    return "the message to answer is no longer there, or is not one you received";
  }
  const to = answerTo(answers);
  if (to.length === 0) return "the message has no address to answer to";
  if (to.length > MAX_RECIPIENTS) {
    return `the message wants answers sent to more than ${MAX_RECIPIENTS} addresses`;
  }
  if (!to.every(isPlainAddress)) return "DeskOS cannot write to an address with such characters";
  return null;
}

/** Refuses what cannot be answered, and anybody but those the owner approved. */
export function envelopeOf(
  reply: ReplyToSend,
  answers: MailMessage | null,
  from?: string,
): Envelope {
  const why = whyNotAnswered(answers);
  if (answers === null || why !== null) throw refuseRequest(`nothing was sent: ${why}`);
  const to = answerTo(answers);
  if (from !== undefined && !isPlainAddress(from)) {
    throw refuseRequest("nothing was sent: DeskOS cannot write to an address with such characters");
  }
  if (reply.to !== undefined && JSON.stringify(reply.to) !== JSON.stringify(to)) {
    throw refuseRequest("nothing was sent: the reply would go to other addresses than approved");
  }
  const { subject } = answers;
  return {
    ...(from === undefined ? {} : { from }),
    to,
    // Gmail keeps a reply in its thread only under the same subject.
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim(),
    answers,
  };
}

/** The address first: the name is the sender's own claim. */
function show({ email, name }: MailPerson): string {
  return name === undefined ? email : `${email} (${cutText(name, MAX_NAME)})`;
}

export function replyPreview({ text }: ReplyToSend, envelope: Envelope): string {
  const { from, to, subject, answers } = envelope;
  const names = new Map([...(answers.reply_to ?? []), answers.from].map((p) => [p?.email, p]));
  const sender = answers.from;
  const same = (email: string) => email.toLowerCase() === sender?.email.toLowerCase();
  const elsewhere = sender !== undefined && !to.some(same);
  const said = shortLine(answers.text);
  const quote = said.length > MAX_QUOTE ? `${cutText(said, MAX_QUOTE)}...` : said;
  return [
    "Reply by email",
    `To: ${to.map((email) => show(names.get(email) ?? { email })).join(", ")}`,
    ...(elsewhere
      ? [`Careful: the message came from ${show(sender)}, but wants answers sent elsewhere`]
      : []),
    ...(from === undefined ? [] : [`From: ${from}`]),
    `Subject: ${subject}`,
    ...(quote === "" ? [] : [`Answers: "${quote}"`]),
    "",
    "Your reply:",
    "",
    text,
  ].join("\n");
}
