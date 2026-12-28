import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    globals: false,
    passWithNoTests: false,
    setupFiles: ["./src/test-support/setup.ts"],
  },
});
