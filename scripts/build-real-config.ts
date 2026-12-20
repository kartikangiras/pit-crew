// Rebuilds src/data/real-config.json: what the crew needs from the real runs, small enough to commit.
//   jobTable  the typical run (stage 3): the median of each test-stage job over the 13 public TypeORM runs in
//             test/data/typeorm-13-runs.json (see `typicalJobTable`).
//   baseline  the three whole-pipeline runs of pit-crew-baseline (labels baseline-1 … 3), read from
//             .work/first-runs/baseline-N/{run.json,jobs.json}: their test-stage jobs, and whether each run counts.
// Run it with: node scripts/build-real-config.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toJobInfo, type RawJob } from "../src/github/rest.ts";
import { isNoResult, stageDurationMs } from "../src/timekeeper/rules.ts";
import { TEST_STAGE_PATTERN, typicalJobTable, type RunJobs } from "../src/timekeeper/job-table.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = <T>(...path: string[]): T => JSON.parse(readFileSync(join(root, ...path), "utf8")) as T;

const { runs } = read<{ runs: RunJobs[] }>("test", "data", "typeorm-13-runs.json");
const jobTable = typicalJobTable(runs);

const stage = new RegExp(TEST_STAGE_PATTERN);
const baseline = [1, 2, 3].map((n) => {
  const dir = join(".work", "first-runs", `baseline-${n}`);
  const run = read<{ id: number; html_url: string; conclusion: string; head_sha: string; display_title: string }>(dir, "run.json");
  if (run.display_title !== `Tests - baseline-${n}`) throw new Error(`${dir} is not the run labelled baseline-${n}: ${run.display_title}`);
  const stageJobs = read<{ jobs: RawJob[] }>(dir, "jobs.json").jobs.filter((job) => stage.test(job.name)).map(toJobInfo);
  // The run itself concluded "failure" because of a lint error (fixed on master since), which is not in the test stage.
  // What counts is what the Timekeeper asks of a new run: a stage with a job that was cancelled, never started or failed
  // outside its tests (a machine problem) is "no result" and is never judged, so it cannot be the yardstick either.
  const noResult = isNoResult(run.conclusion, stageJobs);
  return {
    label: `baseline-${n}`,
    id: run.id,
    url: run.html_url,
    headSha: run.head_sha,
    runConclusion: run.conclusion,
    counted: !noResult,
    reason: noResult ? "a test-stage job failed outside its tests (machine problem), so the run is no result" : "every test-stage job ran its tests",
    stageJobs,
  };
});

const counted = baseline.filter((run) => run.counted);
const out = { stagePattern: TEST_STAGE_PATTERN, jobTable, baseline };
mkdirSync(join(root, "src", "data"), { recursive: true });
writeFileSync(join(root, "src", "data", "real-config.json"), `${JSON.stringify(out)}\n`);
console.log(`job table: ${jobTable.length} jobs`);
for (const run of baseline) console.log(`${run.label} run ${run.id}: ${run.counted ? "counts" : "left out"}, stage ${Math.round(stageDurationMs(run.stageJobs) / 1000)}s (${run.reason})`);
console.log(`counted: ${counted.map((run) => run.id).join(", ")}`);
