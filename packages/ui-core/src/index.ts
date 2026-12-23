// Generic UI shell and panel framework (SPEC 4.3). No domain vocabulary here.
export {
  type AuditEntryView,
  DaemonClient,
  type DaemonClientOptions,
  DaemonError,
  type PackStatusView,
  type PanelView,
  type PendingActionView,
  type UnsentActionView,
  type WorkspaceSummary,
} from "./api/client.ts";
export {
  EventStream,
  type EventStreamOptions,
  type SocketFactory,
  type SocketLike,
  type StreamEvent,
  type StreamStatus,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
} from "./api/event-stream.ts";
export { forgetToken, TOKEN_STORAGE_KEY, type TokenWindow, takeToken } from "./api/token.ts";
export { filterCommands, matchScore, type PaletteCommand } from "./palette/palette.ts";
export { type PanelProps, PanelRegistry } from "./panels/registry.ts";
export {
  App,
  type AppProps,
  type NavView,
  THEME_STORAGE_KEY,
  type Theme,
  type View,
  validFilter,
  WORKSPACE_STORAGE_KEY,
} from "./shell/App.tsx";
export {
  ApprovalsList,
  AuditTable,
  CommandPaletteView,
  formatTime,
  NoToken,
  PanelGrid,
  TextPanel,
} from "./shell/views.tsx";

import { PanelRegistry } from "./panels/registry.ts";
import { TextPanel } from "./shell/views.tsx";

/** A registry with the generic panels core ships. Packs add theirs on top. */
export function createDefaultPanelRegistry(): PanelRegistry {
  const registry = new PanelRegistry();
  registry.register("core.text", TextPanel);
  return registry;
}
