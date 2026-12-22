import { osAdapterContract } from "@deskos/os-contract";
import { SystemOsAdapter } from "./system-os-adapter.ts";

// The adapter for the OS the tests run on. Each platform adapter (M3-T02 to
// M3-T04) passes the same suite here as it lands.
osAdapterContract("system, this machine", () => new SystemOsAdapter());
