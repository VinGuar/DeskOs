import { osAdapterContract } from "@deskos/os-contract";
import { createSystemOsAdapter } from "./system-os-adapter.ts";

// The adapter for the OS the tests run on: on Windows the real one, which
// starts its helper (safe: the contract opens and moves nothing). Each
// platform adapter (M3-T02 to M3-T04) passes the same suite here as it lands.
osAdapterContract("system, this machine", () => createSystemOsAdapter(), {
  cleanup: (os) => os.close?.(),
  timeout: 90_000,
});
