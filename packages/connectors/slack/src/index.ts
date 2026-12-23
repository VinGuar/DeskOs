export {
  type HttpFetch,
  SlackClient,
  type SlackClientOptions,
  SlackFailure,
} from "./client.ts";
export { MAX_CHANNELS, SlackConnector, type SlackConnectorOptions } from "./connector.ts";
export {
  type Endpoint,
  endpoints,
  SLACK_SCOPES,
  SLACK_WRITE_SCOPES,
  type Write,
  writes,
} from "./endpoints.ts";
export type { Conversation, Identity, Message, Page, Posted, User } from "./schemas.ts";
export { MAX_MESSAGE_CHARS, MESSAGE, SLACK_ACT_TYPES } from "./send.ts";
