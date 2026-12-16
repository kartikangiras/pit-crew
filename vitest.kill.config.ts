import { defineConfig } from "vitest/config";

// The kill test starts about 60 pairs of processes; it takes a few minutes.
export default defineConfig({ test: { include: ["test/kill.test.ts"], testTimeout: 600_000 } });
