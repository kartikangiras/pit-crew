import { median } from "../util.ts";
import type { SimJob } from "./calculator.ts";
import { TEST_STEP } from "./rules.ts";

/** The parts of a GitHub job (from `actions/runs/<id>/jobs`) the job table needs. */
export interface RunJob {
  name: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  conclusion: string | null;
  steps: readonly { name: string; started_at: string | null; completed_at: string | null }[];
}

export interface RunJobs {
  id: number;
  jobs: readonly RunJob[];
}

/**
 * The test stage is the database matrix: `tests-linux (<node>) / <database>` and `tests-windows / <database>`.
 * Left out of the table, because they are not part of that stage:
 *  - detect-changes, format, build, docs and tests-codemod (they finish before the matrix starts);
 *  - coverage and all-passed (they only start after the last test job has finished);
 *  - any job that was skipped (it never ran, and its timestamps are meaningless).
 * One exception, found by checking the calculator against real runs: a job created after the matrix starts and
 * before it ends (in all 13 runs exactly `lint` and `tests-legacy-naming-strategies`) shares the same 20 machines,
 * so it is kept as load. See `concurrentJobs`.
 */
const TEST_STAGE = /^tests-(linux \(\d+\)|windows) \/ /;

/** The same pattern as a string, for `ExperimentConfig.stagePattern`. */
export const TEST_STAGE_PATTERN = TEST_STAGE.source;

export const isTestStageJob = (job: RunJob): boolean =>
  TEST_STAGE.test(job.name) && job.conclusion !== "skipped" && job.started_at !== null && job.completed_at !== null;

const ms = (iso: string): number => Date.parse(iso);

/** The test-stage jobs of one run, in the order GitHub lists them. */
export function testStageJobs(jobs: readonly RunJob[]): RunJob[] {
  return jobs.filter(isTestStageJob);
}

/** Time from the first test-stage job's creation to the last one's completion: the stage as it really took. */
export function realStageMs(jobs: readonly RunJob[]): number {
  const stage = testStageJobs(jobs);
  if (stage.length === 0) return 0;
  return Math.max(...stage.map((job) => ms(job.completed_at!))) - Math.min(...stage.map((job) => ms(job.created_at)));
}

/**
 * Jobs that are not in the stage but were created while it ran (not before its first job, not after its last one
 * finished) and ran. They take machines from the stage, so the calculator should see them. Run 46300899698 shows it:
 * its real stage waited for a free machine, and with these two jobs the converged error (30,000 trials) is 13.4%
 * too fast instead of 15.4%. At 3,000 trials that run sits on a knife edge (about half the draws start the slowest
 * job first), so its error is 12.8% or 15.4% depending on the order of the jobs; hence the order is kept as listed.
 */
export function concurrentJobs(jobs: readonly RunJob[]): RunJob[] {
  const stage = testStageJobs(jobs);
  if (stage.length === 0) return [];
  const first = Math.min(...stage.map((job) => ms(job.created_at)));
  const last = Math.max(...stage.map((job) => ms(job.completed_at!)));
  return jobs.filter((job) => {
    if (isTestStageJob(job) || job.conclusion === "skipped" || job.started_at === null || job.completed_at === null) return false;
    return ms(job.created_at) >= first && ms(job.created_at) < last;
  });
}

/**
 * One run's jobs as SimJobs (the test stage and its concurrent jobs): durationMs is completed − started, testMs is
 * the step that matches TEST_STEP (when there is one), readyMs is created − the first test-stage job's created.
 */
export function simJobsOfRun(jobs: readonly RunJob[]): SimJob[] {
  const stage = testStageJobs(jobs);
  if (stage.length === 0) return [];
  const first = Math.min(...stage.map((job) => ms(job.created_at)));
  const kept = new Set<RunJob>([...stage, ...concurrentJobs(jobs)]);
  // In the order GitHub lists them: the simulation picks waiting jobs by random index, so a different order gives other draws.
  return jobs.filter((job) => kept.has(job)).map((job) => {
    const sim: SimJob = { name: job.name, durationMs: ms(job.completed_at!) - ms(job.started_at!), readyMs: ms(job.created_at) - first };
    const step = job.steps.find((s) => TEST_STEP.test(s.name) && s.started_at !== null && s.completed_at !== null);
    if (step) sim.testMs = ms(step.completed_at!) - ms(step.started_at!);
    return sim;
  });
}

/**
 * A typical run, for when the crew needs one for real (`ExperimentConfig.jobTable`): every test-stage job that
 * appears in more than half of the runs (so a Node version that only a few runs test is left out), each with the
 * median of its durationMs, testMs and readyMs over the runs it appears in. The result is a table like a run's own.
 */
export function typicalJobTable(runs: readonly RunJobs[]): SimJob[] {
  const byName = new Map<string, SimJob[]>();
  for (const run of runs) {
    for (const job of simJobsOfRun(run.jobs)) byName.set(job.name, [...(byName.get(job.name) ?? []), job]);
  }
  const table: SimJob[] = [];
  for (const [name, seen] of byName) {
    if (seen.length * 2 <= runs.length) continue;
    const typical: SimJob = { name, durationMs: median(seen.map((j) => j.durationMs)), readyMs: median(seen.map((j) => j.readyMs ?? 0)) };
    const tests = seen.flatMap((j) => (j.testMs === undefined ? [] : [j.testMs]));
    if (tests.length > 0) typical.testMs = median(tests);
    table.push(typical);
  }
  return table;
}
