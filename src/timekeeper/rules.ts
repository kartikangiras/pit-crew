import type { JobInfo } from "../types.ts";
import { median } from "../util.ts";

/** One timed run of the changed job: slowest part, on a known CPU. */
export interface Sample {
  side: "old" | "new";
  cpu: string;
  durationMs: number;
  runUrl: string;
}

export const MIN_USABLE = 3;
export const MAX_PER_SIDE = 10;
export const REQUIRED_REDUCTION = 0.1;
export const MAX_WAIT_MS = 25_000;

const ms = (iso: string | null): number => (iso === null ? Number.NaN : Date.parse(iso));

/** From `started_at` to `completed_at`, so waiting for a machine does not count. */
export function jobDurationMs(job: JobInfo): number {
  return ms(job.completedAt) - ms(job.startedAt);
}

/** From `created_at` to `started_at`: the wait for a machine. */
export function jobWaitMs(job: JobInfo): number {
  return ms(job.startedAt) - ms(job.createdAt);
}

/** A split job takes as long as its slowest part. */
export function slowestPartMs(jobs: readonly JobInfo[]): number {
  return Math.max(...jobs.map(jobDurationMs));
}

/** First job queued to last job finished. */
export function stageDurationMs(jobs: readonly JobInfo[]): number {
  const created = Math.min(...jobs.map((job) => ms(job.createdAt)));
  const done = Math.max(...jobs.map((job) => ms(job.completedAt)));
  return done - created;
}

export type RoundDecision =
  | { status: "too_few"; reason: string }
  | {
      status: "decided";
      /** The CPU model the runs were compared on, or null when all runs were compared. */
      cpu: string | null;
      oldMedianMs: number;
      newMedianMs: number;
      reduction: number;
      fasterEnough: boolean;
    };

/**
 * How many runs per side one round starts, all together: MAX_JOBS divided by the jobs that one old run and
 * one new run need, rounded down, at most 10. A round never adds runs afterwards.
 */
export function runsPerSide(maxJobs: number, oldJobs: number, newJobs: number): number {
  return Math.max(1, Math.min(MAX_PER_SIDE, Math.floor(maxJobs / (oldJobs + newJobs))));
}

/**
 * Compare on the CPU model that has three or more runs on both sides, the one with the most.
 * With no such CPU, compare all the runs. A run counts under the CPU of its slowest part.
 */
export function judgeRound(samples: readonly Sample[]): RoundDecision {
  const olds = samples.filter((s) => s.side === "old");
  const news = samples.filter((s) => s.side === "new");
  if (olds.length < MIN_USABLE || news.length < MIN_USABLE) {
    return { status: "too_few", reason: `only ${olds.length} old and ${news.length} new usable runs (${MIN_USABLE} needed on each side)` };
  }
  let best: { cpu: string; strength: number; total: number } | null = null;
  for (const cpu of new Set(samples.map((s) => s.cpu))) {
    const o = olds.filter((s) => s.cpu === cpu).length;
    const n = news.filter((s) => s.cpu === cpu).length;
    if (o >= MIN_USABLE && n >= MIN_USABLE) {
      const strength = Math.min(o, n);
      if (best === null || strength > best.strength || (strength === best.strength && o + n > best.total)) best = { cpu, strength, total: o + n };
    }
  }
  const pick = (side: "old" | "new") => samples.filter((s) => s.side === side && (best === null || s.cpu === best.cpu)).map((s) => s.durationMs);
  const oldMedianMs = median(pick("old"));
  const newMedianMs = median(pick("new"));
  const reduction = 1 - newMedianMs / oldMedianMs;
  return { status: "decided", cpu: best?.cpu ?? null, oldMedianMs, newMedianMs, reduction, fasterEnough: reduction >= REQUIRED_REDUCTION };
}

export interface PipelineRun {
  jobs: readonly JobInfo[];
  url: string;
}

export interface PipelineDecision {
  keep: boolean;
  reason: string;
  medianMs: number;
  worstWaitMs: number;
}

/** Order or job-count change: no Oracle or SAP job waits over 25 s in any run, and the median beats the baseline. */
export function judgePipeline(
  runs: readonly PipelineRun[],
  baselineMedianMs: number,
  sensitivePattern = "oracle|sap",
): PipelineDecision {
  const pattern = new RegExp(sensitivePattern, "i");
  let worstWaitMs = 0;
  for (const run of runs) {
    for (const job of run.jobs) if (pattern.test(job.name)) worstWaitMs = Math.max(worstWaitMs, jobWaitMs(job));
  }
  const medianMs = median(runs.map((run) => stageDurationMs(run.jobs)));
  if (worstWaitMs > MAX_WAIT_MS) {
    return { keep: false, reason: `an Oracle or SAP job waited ${Math.round(worstWaitMs / 1000)}s for a machine (limit 25s)`, medianMs, worstWaitMs };
  }
  if (!(medianMs < baselineMedianMs)) {
    return { keep: false, reason: `median ${Math.round(medianMs / 1000)}s does not beat the baseline ${Math.round(baselineMedianMs / 1000)}s`, medianMs, worstWaitMs };
  }
  return { keep: true, reason: "no long job waited and the median beats the baseline", medianMs, worstWaitMs };
}

/** The step that runs the tests, whichever way TypeORM spells it. */
export const TEST_STEP = /test:ci|mocha --bail/;

/** A job that failed in its test step: the code is at fault, not the machine. */
export function failedInTests(job: JobInfo): boolean {
  return job.failedStep !== null && TEST_STEP.test(job.failedStep);
}

/**
 * TypeORM's summary job: it `needs` every other job and runs `exit "$EXIT_CODE"`, so when it fails it only repeats what the
 * other jobs' results already say.
 */
export const SUMMARY_JOB = "all-passed";

/**
 * Why a run says nothing about speed or tests, or null when it does. A run that was cancelled, hit a machine problem or failed
 * before its tests is no result, and the reason names the job and the step (or what happened to the run) that made it so.
 * A failed `all-passed` job does not count while another job of the run failed (the matrices run with fail-fast off, so
 * there are no cancelled siblings): it repeats their results. It counts when it is the only failure.
 */
export function noResultReason(conclusion: string | null, jobs: readonly JobInfo[]): string | null {
  if (conclusion === "cancelled" || conclusion === "timed_out") return `the run was ${conclusion === "cancelled" ? "cancelled" : "timed out"}`;
  const cancelled = jobs.find((job) => job.conclusion === "cancelled");
  if (cancelled) return `job "${cancelled.name}" was cancelled`;
  const notStarted = jobs.find((job) => job.startedAt === null);
  if (notStarted) return `job "${notStarted.name}" never started`;
  const failed = jobs.filter((job) => job.conclusion === "failure");
  const others = failed.filter((job) => job.name !== SUMMARY_JOB);
  const outside = (others.length > 0 ? others : failed).find((job) => !failedInTests(job));
  if (outside) return `job "${outside.name}" failed outside the tests, at step "${outside.failedStep ?? "unknown"}"`;
  return null;
}

/** A run that was cancelled, hit a machine problem or failed before its tests says nothing about speed. */
export function isNoResult(conclusion: string | null, jobs: readonly JobInfo[]): boolean {
  return noResultReason(conclusion, jobs) !== null;
}

/** The run's own test jobs failed in their test step. */
export function hasTestFailure(jobs: readonly JobInfo[]): boolean {
  return jobs.some((job) => job.conclusion === "failure" && failedInTests(job));
}
