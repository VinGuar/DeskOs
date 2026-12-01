import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/adapters/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**", "packages/adapters/*/src/**", "apps/*/src/**"],
      exclude: ["**/*.test.ts"],
    },
  },
});
