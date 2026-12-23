import { osAdapterContract } from "@deskos/os-contract";
import { createSystemOsAdapter } from "./system-os-adapter.ts";

// The adapter for the OS the tests run on: on Windows and macOS the real
// one, which starts its helper (safe: the contract opens and moves nothing,
// and never shows macOS's Accessibility prompt). Linux (M3-T04) passes the
// same suite here when it lands.
const onMac = process.platform === "darwin";

osAdapterContract("system, this machine", () => createSystemOsAdapter({ promptForAccess: false }), {
  cleanup: (os) => os.close?.(),
  // The first run on a Mac builds the helper with clang.
  timeout: onMac ? 240_000 : 90_000,
  // A Mac keyboard stops at F20.
  ...(onMac ? { hotkey: "Ctrl+Alt+Shift+F19" } : {}),
});
