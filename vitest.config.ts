import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.{ts,tsx}",
      "packages/adapters/*/src/**/*.test.{ts,tsx}",
      "apps/*/src/**/*.test.{ts,tsx}",
      "scripts/**/*.test.ts",
    ],
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**", "packages/adapters/*/src/**", "apps/*/src/**"],
      exclude: ["**/*.test.ts", "**/*.test.tsx"],
    },
  },
});
