import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/kill.test.ts", "node_modules/**"], // slow: `pnpm run kill-test`
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "clover", "json", "lcov"], // vitest's defaults plus lcov, which sonar-project.properties reads
      include: ["src/**/*.ts"],
      thresholds: { lines: 80, statements: 80, functions: 80, branches: 70 },
    },
  },
});
