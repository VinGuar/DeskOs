import { osAdapterContract } from "@deskos/os-contract";
import { FakeOsAdapter } from "./fake-os-adapter.ts";

osAdapterContract(
  "fake, every capability",
  () =>
    new FakeOsAdapter({
      windows: [
        {
          id: "w1",
          app: "editor",
          monitorId: "m1",
          rect: { x: 0, y: 0, width: 960, height: 1040 },
          open: { kind: "folder", path: "/home/me/code" },
        },
      ],
    }),
);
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
        windowList: false,
      },
    }),
);
osAdapterContract(
  "fake, placement without virtual desktops",
  () => new FakeOsAdapter({ capabilities: { virtualDesktops: false } }),
);
