// The crew as its own process, for the kill test: node crew-child.ts <root> <flags-json> <tirion-delay-ms>
import { KillSwitch, KillableExperiment } from "./killswitch.ts";
import { createHarness } from "./harness.ts";
import { runExperiment } from "../workflow.ts";

const [root, flagsJson, delay] = process.argv.slice(2) as [string, string, string];
const ks = new KillSwitch();
const h = await createHarness({ root, flags: JSON.parse(flagsJson) as Record<string, unknown>, tirionDelayMs: Number(delay), instrument: ks.instrument });
const record = await runExperiment(new KillableExperiment(h.deps, ks), h.runDir, "exp-001", () => h.store.load("exp-001"));
console.log(`done ${record.verdict}`);
