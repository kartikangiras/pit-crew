import type { Evidence, GitHubPort, JobInfo, RunInfo } from "../types.ts";
import { sleep } from "../util.ts";
import { isNoResult } from "./rules.ts";

/** Remembers that a side effect may have started, across restarts. */
export interface IntentStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface RunRequest {
  ref: string;
  only: string;
  /** Fixed, such as `exp-003/time-1/new-2`. A restart finds the run by this. */
  label: string;
  /** How many jobs this run puts on GitHub's machines. */
  jobs: number;
}

export interface RunResult {
  request: RunRequest;
  /** The run that gave the result; a retry has its own label. */
  run: RunInfo;
  jobs: JobInfo[];
  /** Cancelled, machine error and the like, even after one retry. */
  noResult: boolean;
}

export interface TimekeeperOptions {
  maxJobs: number;
  intents: IntentStore;
  pollMs?: number;
  /** How long a dispatched run may take to show up in the list, before we dispatch again. */
  visibleWithinMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Plain code that starts runs, reads times and never calls a model. */
export class Timekeeper {
  private readonly gh: GitHubPort;
  private readonly opt: Required<TimekeeperOptions>;
  private used = 0;
  private waiters: (() => void)[] = [];

  constructor(gh: GitHubPort, options: TimekeeperOptions) {
    this.gh = gh;
    this.opt = { pollMs: 10_000, visibleWithinMs: 120_000, sleep, now: Date.now, ...options };
  }

  /** Run many runs at once without ever having more than `maxJobs` jobs running or waiting. */
  async runMany(requests: readonly RunRequest[]): Promise<RunResult[]> {
    return Promise.all(requests.map((request) => this.withCapacity(request.jobs, () => this.runWithRetry(request))));
  }

  /** A whole-pipeline run: nothing else runs beside it. */
  async runExclusive(request: RunRequest): Promise<RunResult> {
    return this.withCapacity(this.opt.maxJobs, () => this.runWithRetry(request));
  }

  async evidence(run: RunInfo, artifactName: string): Promise<Evidence[] | null> {
    const names = (await this.gh.listArtifacts(run.id)).filter((n) => n.startsWith(`evidence-${artifactName}`));
    if (names.length === 0) return null;
    const out: Evidence[] = [];
    for (const name of names) {
      const text = await this.gh.downloadArtifact(run.id, name);
      if (text === null) return null;
      out.push(JSON.parse(text) as Evidence);
    }
    return out;
  }

  async coverage(run: RunInfo, artifactName: string): Promise<string[] | null> {
    const names = (await this.gh.listArtifacts(run.id)).filter((n) => n.startsWith(`coverage-${artifactName}`));
    if (names.length === 0) return null;
    const out: string[] = [];
    for (const name of names) {
      const text = await this.gh.downloadArtifact(run.id, name);
      if (text === null) return null;
      out.push(text);
    }
    return out;
  }

  private async runWithRetry(request: RunRequest): Promise<RunResult> {
    const first = await this.runOnce(request);
    if (!first.noResult) return first;
    return this.runOnce({ ...request, label: `${request.label}/retry-1` }, request);
  }

  private async runOnce(request: RunRequest, original: RunRequest = request): Promise<RunResult> {
    const started = await this.ensureRun(request);
    let run = started;
    while (run.status !== "completed") {
      await this.opt.sleep(this.opt.pollMs);
      run = await this.gh.getRun(started.id);
    }
    const jobs = await this.gh.listJobs(run.id);
    return { request: original, run, jobs, noResult: isNoResult(run.conclusion, jobs) };
  }

  /** Reuse a run with this label; dispatch only when there is none and none may be on its way. */
  private async ensureRun(request: RunRequest): Promise<RunInfo> {
    const existing = await this.gh.findRunByLabel(request.label);
    if (existing !== null) return existing;
    const key = `dispatch:${request.label}`;
    const earlier = this.opt.intents.get(key);
    if (earlier === undefined) {
      this.opt.intents.set(key, String(this.opt.now()));
      await this.gh.dispatch({ ref: request.ref, only: request.only, label: request.label });
    }
    const since = Number(this.opt.intents.get(key));
    for (;;) {
      const found = await this.gh.findRunByLabel(request.label);
      if (found !== null) return found;
      if (this.opt.now() - since > this.opt.visibleWithinMs) {
        // Dispatched, but never showed up: dispatch once more, and say so in the marker.
        this.opt.intents.set(key, String(this.opt.now()));
        await this.gh.dispatch({ ref: request.ref, only: request.only, label: request.label });
      }
      await this.opt.sleep(this.opt.pollMs);
    }
  }

  private async withCapacity<T>(weight: number, work: () => Promise<T>): Promise<T> {
    const need = Math.min(weight, this.opt.maxJobs);
    while (this.used + need > this.opt.maxJobs) await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.used += need;
    try {
      return await work();
    } finally {
      this.used -= need;
      const waiting = this.waiters;
      this.waiters = [];
      for (const wake of waiting) wake();
    }
  }
}
