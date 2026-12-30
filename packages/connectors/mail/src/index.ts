export { composeMail, isPlainAddress, type MailToSend } from "./compose.ts";
export { MailFilesConnector, type MailFilesConnectorOptions } from "./connector.ts";
export { describeMail } from "./describe.ts";
export { decodeEntities, htmlToText } from "./html.ts";
export { type MailItem, readMail } from "./mail-file.ts";
export { type FoundMail, MAX_MAIL_BYTES, readMbox } from "./mbox.ts";
export {
  type MailContent,
  type MailMessage,
  type MailPart,
  type MailPerson,
  type MailSource,
  mailPeople,
  readContent,
  sourceId,
} from "./message.ts";
export {
  type Envelope,
  envelopeOf,
  MAX_REPLY_CHARS,
  REPLY,
  type ReplyToSend,
  readReply,
  replyPreview,
} from "./reply.ts";
export { triageMail } from "./triage.ts";
