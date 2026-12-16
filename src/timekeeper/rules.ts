import type { JobInfo } from "../types.ts";
import { median } from "../util.ts";

/** One timed run of the changed job: slowest part, on a known CPU. */
export interface Sample {
  side: "old" | "new";
  cpu: string;
  durationMs: number;
  runUrl: string;
}

export const MIN_PER_SIDE = 3;
export const MAX_PER_SIDE = 9;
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
  | { status: "need_more"; reason: string }
  | { status: "inconclusive"; reason: string }
  | {
      status: "decided";
      cpu: string;
      oldMedianMs: number;
      newMedianMs: number;
      reduction: number;
      fasterEnough: boolean;
    };

/**
 * Compare old against new on one CPU model only, with at least three runs on each side.
 * With no such CPU, ask for one more run on each side, up to nine.
 */
export function judgeRound(samples: readonly Sample[]): RoundDecision {
  const cpus = [...new Set(samples.map((s) => s.cpu))];
  let best: { cpu: string; strength: number } | null = null;
  for (const cpu of cpus) {
    const old = samples.filter((s) => s.cpu === cpu && s.side === "old").length;
    const neu = samples.filter((s) => s.cpu === cpu && s.side === "new").length;
    if (old >= MIN_PER_SIDE && neu >= MIN_PER_SIDE) {
      const strength = Math.min(old, neu);
      if (best === null || strength > best.strength) best = { cpu, strength };
    }
  }
  if (best === null) {
    const perSide = Math.min(
      samples.filter((s) => s.side === "old").length,
      samples.filter((s) => s.side === "new").length,
    );
    return perSide >= MAX_PER_SIDE
      ? { status: "inconclusive", reason: `no CPU model has ${MIN_PER_SIDE} runs on each side after ${MAX_PER_SIDE} runs per side` }
      : { status: "need_more", reason: `no CPU model has ${MIN_PER_SIDE} runs on each side yet` };
  }
  const pick = (side: "old" | "new") =>
    samples.filter((s) => s.cpu === best!.cpu && s.side === side).map((s) => s.durationMs);
  const oldMedianMs = median(pick("old"));
  const newMedianMs = median(pick("new"));
  const reduction = 1 - newMedianMs / oldMedianMs;
  return { status: "decided", cpu: best.cpu, oldMedianMs, newMedianMs, reduction, fasterEnough: reduction >= REQUIRED_REDUCTION };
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

/** A run that was cancelled or hit a machine problem says nothing about speed. */
export function isNoResult(conclusion: string | null, jobs: readonly JobInfo[]): boolean {
  if (conclusion === "cancelled" || conclusion === "timed_out") return true;
  return jobs.some((job) => job.conclusion === "cancelled" || job.startedAt === null);
}
