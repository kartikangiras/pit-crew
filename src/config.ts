import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ideaKey, type TriedIdea } from "./agents.ts";
import type { ExperimentConfig } from "./experiment.ts";
import { targetFor } from "./targets.ts";
import type { SimJob } from "./timekeeper/calculator.ts";
import { byCode, median, readJson } from "./util.ts";
import type { JobInfo } from "./types.ts";
import { stageDurationMs } from "./timekeeper/rules.ts";
import type { ExperimentRecord } from "./types.ts";

export const DEFAULT_MAX_JOBS = 20;
export const DEFAULT_BUDGET_USD = 15;
/** The Mechanic's clone of the fork, inside this project and ignored by git. */
export const FORK_DIR = ".work/fork";
export const FORK_URL = /github\.com[:/]kartikangiras\/typeorm(\.git)?$/;

/** A positive whole number from the environment, or the default; throws on anything else, naming the variable only. */
export function maxJobsFrom(env: NodeJS.ProcessEnv): number {
  const text = env.MAX_JOBS?.trim();
  if (!text) return DEFAULT_MAX_JOBS;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error("MAX_JOBS must be a whole number of at least 1");
  return value;
}

/** A positive amount of US dollars from the environment, or the default; throws on anything else, naming the variable only. */
export function budgetFrom(env: NodeJS.ProcessEnv): number {
  const text = env.BUDGET_USD?.trim();
  if (!text) return DEFAULT_BUDGET_USD;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw new Error("BUDGET_USD must be a number above 0");
  return value;
}

/** One whole-pipeline run of the baseline branch, as saved by scripts/build-real-config.ts. */
export interface BaselineRun {
  label: string;
  id: number;
  url: string;
  headSha: string;
  runConclusion: string;
  /** Whether the run is a yardstick. See `baselineOf`. */
  counted: boolean;
  reason: string;
  /** Its test-stage jobs, as the Timekeeper reads a new run's. */
  stageJobs: JobInfo[];
}

export interface RealData {
  stagePattern: string;
  jobTable: SimJob[];
  baseline: BaselineRun[];
}

export const loadRealData = (file = fileURLToPath(new URL("./data/real-config.json", import.meta.url))): RealData => JSON.parse(readFileSync(file, "utf8")) as RealData;

/**
 * The baseline: the whole-pipeline runs of `pit-crew-baseline` that count, and their median time, worked out with
 * `stageDurationMs`, the function `judgePipeline` uses on a new run (first test job created to last one finished).
 *
 * Baseline 1 and 2 count. Baseline 3 does not: it lost its Oracle Node 22 job to an unhealthy container before any test ran.
 * The Timekeeper calls such a run "no result" and never judges it, so it can't be the yardstick for the runs it is
 * compared with. (It also has no evidence or coverage file for that job, which the tests-and-coverage comparison needs.)
 * All three concluded "failure" only because of a lint error at evidence-reporter.ts:19, which is outside the test stage
 * and fixed on master; that does not matter for the stage's time. The median of two runs is their mean: 701 s.
 * Run baseline-3 again to get a third.
 */
export function baselineOf(data: RealData): { medianMs: number; runIds: number[] } {
  const counted = data.baseline.filter((run) => run.counted);
  if (counted.length === 0) throw new Error("no baseline run counts");
  return { medianMs: median(counted.map((run) => stageDurationMs(run.stageJobs))), runIds: counted.map((run) => run.id) };
}

/** Jobs a run of `only` (such as `oracle-22`) puts on the machines: the test jobs of that database and Node version. */
export function jobsPerRun(table: readonly SimJob[], only: string): number {
  const dash = only.lastIndexOf("-"); // `oracle-22`: the Node version follows the last dash (no backtracking regex)
  const node = only.slice(dash + 1);
  if (dash < 1 || node === "" || !/^\d+$/.test(node)) return table.length; // "all"
  const regex = new RegExp(targetFor(only.slice(0, dash), Number(node)).jobRegex);
  return Math.max(1, table.filter((job) => regex.test(job.name)).length);
}

/** Every finished experiment of every night that picked an idea, with its verdict and reason, oldest first. */
export function triedIdeas(runsRoot: string): TriedIdea[] {
  const tried: TriedIdea[] = [];
  if (!existsSync(runsRoot)) return tried;
  for (const date of readdirSync(runsRoot).sort(byCode)) {
    const dir = join(runsRoot, date, "experiments");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort(byCode)) {
      if (!file.endsWith(".json") || file.endsWith(".checkpoint.json")) continue;
      const record = readJson<ExperimentRecord>(join(dir, file));
      if (record?.verdict !== undefined && record.pick) {
        tried.push({ idea: record.pick.pick.idea, key: ideaKey(record.pick.pick), verdict: record.verdict, reason: record.verdictReason ?? "" });
      }
    }
  }
  return tried;
}

/** One line for each finished experiment of every night, so the Analyst does not try the same thing twice. */
export function historyLines(runsRoot: string): string[] {
  return triedIdeas(runsRoot).map((t) => `${t.idea}: ${t.verdict} (${t.reason})`);
}

/** Ideas to try, in order. Tried ones show up in the history, with the verdict and the reason. */
export const BACKLOG = [
  "Split oracle into two parts",
  "Split sap into two parts",
  "Start the long jobs first: the quick ones (such as lint) wait a little so that Oracle and SAP take the machines first. A job is delayed only by making it depend (needs:) on a short timer job (a separate job that only waits); never a sleep inside the job. TypeORM's test jobs are matrix calls of reusable workflows, so delaying some matrix entries means giving them their own call. Set delayVia: needs",
  "Cut SAP's 4-minute start-up wait",
  "Split mssql into two parts",
  "Rebalance CockroachDB's 6 parts",
  "Anything you find in the timings and logs that this list misses",
];

export interface ConfigOptions {
  data?: RealData;
  runsRoot: string;
  /** A suggestion from `--idea`: it goes first in the backlog. */
  idea?: string;
}

/** The real configuration for the fork: master, the real job table and the real baseline. */
export function realConfig(env: NodeJS.ProcessEnv, options: ConfigOptions): ExperimentConfig {
  const data = options.data ?? loadRealData();
  const baseline = baselineOf(data);
  return {
    baseRef: "master",
    baselineRef: "pit-crew-baseline",
    branchPrefix: "pit-crew",
    maxGateFixes: 2,
    gatePollMs: 30_000,
    gateTimeoutMs: 30 * 60_000,
    maxJobs: maxJobsFrom(env),
    nodes: [22, 26],
    jobsPerRun: (only) => jobsPerRun(data.jobTable, only),
    // A typical run: the median of each test-stage job over 13 real TypeORM runs (scripts/build-real-config.ts).
    jobTable: () => data.jobTable.map((job) => ({ ...job })),
    analystContext: () => ({
      backlog: [...(options.idea ? [`Suggested by the operator, try this first: ${options.idea}`] : []), ...BACKLOG],
      history: historyLines(options.runsRoot),
      tried: triedIdeas(options.runsRoot),
    }),
    baselineMedianMs: () => baseline.medianMs,
    baselineRunIds: () => baseline.runIds,
    stagePattern: data.stagePattern,
  };
}
