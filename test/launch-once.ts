// Run as its own process: launch the stand-in Tirion and wait for it, with nothing else keeping the process alive.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCENARIO_SCRIPT } from "../src/fakes/harness.ts";
import { FakeTirion } from "../src/fakes/tirion.ts";

const dir = mkdtempSync(join(tmpdir(), "pitcrew-launch-"));
const tirion = new FakeTirion({ stateDir: join(dir, "state"), script: SCENARIO_SCRIPT, delayMs: 300 });
const exit = await tirion.launch({ sessionId: "s", prompt: "Plant this bug on a branch", cwd: dir, resultFile: join(dir, "r.json") });
console.log(`exit ${exit.exitCode}`);
