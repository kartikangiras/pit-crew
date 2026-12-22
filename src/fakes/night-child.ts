// The overnight crew as its own process, for the kill test: node night-child.ts <root> <flags-json> <tirion-delay-ms>
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runNight } from "../night.ts";
import { newId } from "../runs.ts";
import { nightBuild } from "./harness.ts";
import { KillSwitch, KillableExperiment } from "./killswitch.ts";

const [root, flagsJson, delay] = process.argv.slice(2) as [string, string, string];
const runsRoot = join(root, "runs");
const ks = new KillSwitch();

/** A clock that moves one second for each experiment on disk: the same ids and times in every run, killed or not. */
const experimentsOnDisk = (): number =>
  existsSync(runsRoot)
    ? readdirSync(runsRoot).reduce((sum, night) => {
        const dir = join(runsRoot, night, "experiments");
        return sum + (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".checkpoint.json")).length : 0);
      }, 0)
    : 0;
/** Re-measuring runs of master that were recorded: each moves the clock three hours on, so the night's end comes after two of them. */
const remeasuredOnDisk = (): number => {
  try {
    return (JSON.parse(readFileSync(join(runsRoot, "2026-12-16", "remeasure.json"), "utf8")) as { runs: unknown[] }).runs.length;
  } catch {
    return 0;
  }
};
const now = () => new Date(2026, 11, 16, 1, 0, experimentsOnDisk() + remeasuredOnDisk() * 3 * 3600);

const build = nightBuild(root, { flags: JSON.parse(flagsJson) as Record<string, unknown>, tirionDelayMs: Number(delay), instrument: ks.instrument });

const result = await runNight({
  runsRoot,
  spec: { hours: 6 },
  now,
  io: { out: (line) => console.log(line) },
  build,
  newId,
  sleep: async () => {},
  makeExperiment: (deps) => new KillableExperiment(deps, ks, (id) => (id.endsWith("010000") ? "" : "next/")),
  point: (name) => ks.point(name),
});
console.log(`done ${result.code} ${result.state.stopReason ?? ""}`);
