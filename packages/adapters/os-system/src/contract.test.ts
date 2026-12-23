import { osAdapterContract } from "@deskos/os-contract";
import { createSystemOsAdapter } from "./system-os-adapter.ts";

// The adapter for the OS the tests run on, which starts its helper (safe:
// the contract opens and moves nothing, and never shows macOS's
// Accessibility prompt). On Linux it is whatever session the tests run in:
// CI has none, so every capability answers "not supported". The Linux
// adapter on a real X server runs the suite in os-linux's real-desk.test.ts.
const onMac = process.platform === "darwin";

osAdapterContract("system, this machine", () => createSystemOsAdapter({ promptForAccess: false }), {
  cleanup: (os) => os.close?.(),
  // The first run on a Mac builds the helper with clang.
  timeout: onMac ? 240_000 : 90_000,
  // A Mac keyboard stops at F20.
  ...(onMac ? { hotkey: "Ctrl+Alt+Shift+F19" } : {}),
});
