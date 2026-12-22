import { osAdapterContract } from "@deskos/os-contract";
import { FakeOsAdapter } from "./fake-os-adapter.ts";

osAdapterContract("fake, every capability", () => new FakeOsAdapter());
osAdapterContract(
  "fake, no capabilities",
  () =>
    new FakeOsAdapter({
      capabilities: {
        hotkeys: false,
        windowLayout: false,
        virtualDesktops: false,
        monitors: false,
        notifications: false,
        focusWindow: false,
      },
    }),
);
osAdapterContract(
  "fake, placement without virtual desktops",
  () => new FakeOsAdapter({ capabilities: { virtualDesktops: false } }),
);
