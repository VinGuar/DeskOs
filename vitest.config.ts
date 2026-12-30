import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.{ts,tsx}",
      "packages/adapters/*/src/**/*.test.{ts,tsx}",
      "packages/connectors/*/src/**/*.test.{ts,tsx}",
      "apps/*/src/**/*.test.{ts,tsx}",
      "scripts/**/*.test.ts",
    ],
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: [
        "packages/*/src/**",
        "packages/adapters/*/src/**",
        "packages/connectors/*/src/**",
        "apps/*/src/**",
      ],
      // Entry points only wire things together; their parts are tested.
      exclude: [
        "**/*.test.ts",
        "**/*.test.tsx",
        "apps/daemon/src/main.ts",
        "apps/daemon/src/connect-main.ts",
        "apps/daemon/src/recording/record-main.ts",
        "apps/daemon/src/terminal/terminal-main.ts",
        "apps/web/src/main.tsx",
        "packages/testkit/src/fake-claude/bin.mjs",
        // Child processes for real-process tests; they run outside the coverage hook.
        "**/*.fixture.ts",
      ],
      // SPEC 10.2 floors. CI runs coverage on ubuntu. Safety-critical modules
      // also get mutation testing (pnpm test:mutation, thresholds in TESTING.md).
      thresholds: {
        "packages/core/src/**": { lines: 85, branches: 85, functions: 85, statements: 85 },
        "apps/daemon/src/**": { lines: 85, branches: 85, functions: 85, statements: 85 },
      },
    },
  },
});
