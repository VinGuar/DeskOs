import "@deskos/ui-core/styles.css";
import {
  App,
  createDefaultPanelRegistry,
  DaemonClient,
  EventStream,
  forgetToken,
  NoToken,
  type SocketLike,
  type Theme,
  takeToken,
} from "@deskos/ui-core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

function applyTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

function onUnauthorized(): void {
  forgetToken(window);
}

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");
const root = createRoot(container);
const token = takeToken(window);

if (token === null) {
  root.render(<NoToken />);
} else {
  const client = new DaemonClient({ baseUrl: "", token });
  const stream = new EventStream({
    url: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    token,
    socket: (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike,
  });
  root.render(
    <StrictMode>
      <App
        client={client}
        stream={stream}
        registry={createDefaultPanelRegistry()}
        storage={window.localStorage}
        applyTheme={applyTheme}
        onUnauthorized={onUnauthorized}
      />
    </StrictMode>,
  );
}
