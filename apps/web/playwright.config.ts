import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

// One daemon for the whole run. Port and token are shared with the harness
// and the tests through the environment.
process.env.DESKOS_E2E_PORT ??= "47911";
process.env.DESKOS_E2E_TOKEN ??= randomBytes(32).toString("base64url");
const port = Number(process.env.DESKOS_E2E_PORT);

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["list"], ["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node --experimental-strip-types e2e/harness.ts",
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
