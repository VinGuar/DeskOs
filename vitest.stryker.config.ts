import { defineConfig } from "vitest/config";

// Mutation testing (SPEC 10.2) runs only the suites that exercise the
// safety-critical modules listed in stryker.config.json.
export default defineConfig({
  test: {
    include: [
      "packages/core/src/approvals/**/*.test.ts",
      "packages/core/src/connectors/**/*.test.ts",
      "apps/daemon/src/security.test.ts",
      "packages/core/src/redact/**/*.test.ts",
    ],
    testTimeout: 20_000,
  },
});
