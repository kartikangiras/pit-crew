import type { Modification } from "../types.ts";
import { median, seededRandom } from "../util.ts";

export const DEFAULT_SETUP_MS = 120_000;
/** What a timer job spends starting up, besides the delay it waits. */
export const TIMER_STARTUP_MS = 15_000;

export interface SimJob {
  name: string;
  /** From `started_at` to `completed_at`. */
  durationMs: number;
  /** Tests only, without start-up; for the Analyst's eyes, not used in the simulation. */
  testMs?: number;
  /** When the job becomes ready, counted from the first job's creation. Default 0. */
  readyMs?: number;
}

export interface SimOptions {
  machines?: number;
  trials?: number;
  seed?: number;
}

/**
 * Simulate the test stage: every job waits for a free machine and waiting jobs start in random order.
 * Returns the median time from the first job being queued to the last one finishing.
 */
export function simulateStage(jobs: readonly SimJob[], options: SimOptions = {}): number {
  const machines = options.machines ?? 20;
  const trials = options.trials ?? 3000;
  const random = seededRandom(options.seed ?? 1);
  if (jobs.length === 0) return 0;
  const results: number[] = [];
  for (let trial = 0; trial < trials; trial++) results.push(oneTrial(jobs, machines, random));
  return median(results);
}

function oneTrial(jobs: readonly SimJob[], machines: number, random: () => number): number {
  const waiting = jobs.map((job) => ({ ready: job.readyMs ?? 0, duration: job.durationMs }));
  const free = new Array<number>(Math.min(machines, jobs.length)).fill(0);
  let makespan = 0;
  while (waiting.length > 0) {
    let machine = 0;
    for (let i = 1; i < free.length; i++) if (free[i]! < free[machine]!) machine = i;
    let now = free[machine]!;
    let candidates = indexesReady(waiting, now);
    if (candidates.length === 0) {
      now = Math.min(...waiting.map((job) => job.ready));
      candidates = indexesReady(waiting, now);
    }
    const chosen = candidates[Math.floor(random() * candidates.length)]!;
    const [job] = waiting.splice(chosen, 1);
    const end = now + job!.duration;
    free[machine] = end;
    if (end > makespan) makespan = end;
  }
  return makespan;
}

function indexesReady(waiting: readonly { ready: number }[], now: number): number[] {
  const out: number[] = [];
  waiting.forEach((job, index) => {
    if (job.ready <= now) out.push(index);
  });
  return out;
}

/** Apply an idea's change to a job table, without touching the input. */
export function applyModification(jobs: readonly SimJob[], mod: Modification): SimJob[] {
  const pattern = new RegExp(mod.match);
  const out: SimJob[] = [];
  const delay = mod.readyAfterMs ?? 0;
  // A delay made through `needs:` leaves the delayed jobs without a machine until the timer is done. Any other delay (a sleep
  // inside the job) holds the job's machine for the whole wait: the job is ready at its normal time and takes the delay longer.
  const throughNeeds = delay > 0 && mod.delayVia === "needs";
  let matched = false;
  for (const job of jobs) {
    if (!pattern.test(job.name)) {
      out.push({ ...job });
      continue;
    }
    matched = true;
    const ready = (job.readyMs ?? 0) + (throughNeeds ? delay : 0);
    const base = (mod.durationMs ?? job.durationMs * (mod.scale ?? 1)) + (delay > 0 && !throughNeeds ? delay : 0);
    const parts = mod.split ?? 1;
    if (parts <= 1) {
      out.push({ ...job, durationMs: base, readyMs: ready });
      continue;
    }
    // Every part repeats the start-up: what the job spends outside its tests, when we know it.
    const outsideTests = job.testMs === undefined ? DEFAULT_SETUP_MS : Math.max(0, job.durationMs - job.testMs);
    const setup = Math.min(mod.setupMs ?? outsideTests, base);
    for (let part = 1; part <= parts; part++) {
      out.push({ ...job, name: `${job.name} (part ${part}/${parts})`, durationMs: setup + (base - setup) / parts, readyMs: ready });
    }
  }
  // The one timer job: ready at 0, holding a machine for the delay plus its start-up.
  if (throughNeeds && matched) {
    out.push({ name: `timer (wait ${Math.round(delay / 1000)}s)`, durationMs: delay + TIMER_STARTUP_MS, readyMs: 0 });
  }
  return out;
}

/** Ideas on top of each other, in order. */
export function applyModifications(jobs: readonly SimJob[], mods: readonly Modification[]): SimJob[] {
  return mods.reduce<SimJob[]>((table, mod) => applyModification(table, mod), jobs.map((job) => ({ ...job })));
}

/** Replace each matching job by `parts` jobs that take `ratio` times as long as the job did: what the timing round measured. */
export function applyMeasured(jobs: readonly SimJob[], pattern: string, parts: number, ratio: number): SimJob[] {
  const re = new RegExp(pattern);
  const out: SimJob[] = [];
  for (const job of jobs) {
    if (!re.test(job.name)) {
      out.push({ ...job });
      continue;
    }
    for (let part = 1; part <= parts; part++) {
      out.push({ ...job, name: parts > 1 ? `${job.name} (part ${part}/${parts})` : job.name, durationMs: job.durationMs * ratio });
    }
  }
  return out;
}

export interface Estimate {
  baselineMs: number;
  estimateMs: number;
}

/** The calculator the Analyst puts every idea through: the stage before and after a change. */
export function estimateChange(jobs: readonly SimJob[], mod: Modification | readonly Modification[], options: SimOptions = {}): Estimate {
  const mods = Array.isArray(mod) ? (mod as readonly Modification[]) : [mod as Modification];
  return {
    baselineMs: simulateStage(jobs, options),
    estimateMs: simulateStage(applyModifications(jobs, mods), options),
  };
}
