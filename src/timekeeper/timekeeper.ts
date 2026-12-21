import type { Evidence, GitHubPort, JobInfo, RunInfo } from "../types.ts";
import { sleep } from "../util.ts";
import { partOfArtifact, versionOfArtifact } from "../targets.ts";
import { hasTestFailure, noResultReason } from "./rules.ts";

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
  /** Run once more if a job fails in its test step. For the new version in a timing round. */
  retryOnTestFailure?: boolean;
}

/** A successful run without the evidence or coverage file it should have uploaded. Reported, never skipped. */
export class MissingEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingEvidenceError";
  }
}

export interface PartEvidence {
  part: number;
  /** `14.22` for `evidence-postgres-14.22-…`; "" when the job has no version. */
  version: string;
  evidence: Evidence;
}

export interface RunResult {
  request: RunRequest;
  /** The run that gave the result; a retry has its own label. */
  run: RunInfo;
  jobs: JobInfo[];
  /** Cancelled, machine error, failed before the tests and the like, even after one retry. */
  noResult: boolean;
  /** When `noResult`: the job and step (or what happened to the run) that made it so. */
  noResultReason: string | null;
  /** A job failed in its test step (after the retry, if the request asked for one). */
  testFailed: boolean;
}

export interface TimekeeperOptions {
  maxJobs: number;
  intents: IntentStore;
  pollMs?: number;
  /**
   * How long a dispatched run may take to show up in the list, before we look once more (in a fresh list) and then dispatch
   * again. Real runs sometimes sit queued and invisible for several minutes, and a second run with the same label competes
   * for machines and skews the timing, so the default is 6 minutes.
   */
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
    this.opt = { pollMs: 10_000, visibleWithinMs: 360_000, sleep, now: Date.now, ...options };
  }

  /** Run many runs at once without ever having more than `maxJobs` jobs running or waiting. */
  async runMany(requests: readonly RunRequest[]): Promise<RunResult[]> {
    return Promise.all(requests.map((request) => this.withCapacity(request.jobs, () => this.runWithRetry(request))));
  }

  /** A whole-pipeline run: nothing else runs beside it. */
  async runExclusive(request: RunRequest): Promise<RunResult> {
    return this.withCapacity(this.opt.maxJobs, () => this.runWithRetry(request));
  }

  /** The evidence files of a run, one per part. Part 0 is a job that is not split. */
  async evidence(run: RunInfo, pattern: string, expectedParts?: number): Promise<PartEvidence[]> {
    const files = await this.artifactTexts(run, pattern, expectedParts);
    return files.map((file) => ({ part: partOfArtifact(file.name), version: versionOfArtifact(file.name), evidence: JSON.parse(file.text) as Evidence }));
  }

  /** The `lcov.info` files of a run, one per part. */
  async coverage(run: RunInfo, pattern: string, expectedParts?: number): Promise<string[]> {
    return (await this.artifactTexts(run, pattern, expectedParts)).map((file) => file.text);
  }

  /** Throws MissingEvidenceError when there is none, or fewer than the job's parts. */
  private async artifactTexts(run: RunInfo, pattern: string, expectedParts?: number): Promise<{ name: string; text: string }[]> {
    const re = new RegExp(pattern);
    const names = (await this.gh.listArtifacts(run.id)).filter((n) => re.test(n));
    if (names.length === 0) throw new MissingEvidenceError(`run ${run.url} succeeded but uploaded no artifact matching ${pattern}`);
    if (expectedParts !== undefined && names.length !== expectedParts) {
      throw new MissingEvidenceError(`run ${run.url} has ${names.length} artifact(s) matching ${pattern} for ${expectedParts} job part(s)`);
    }
    const out: { name: string; text: string }[] = [];
    for (const name of names) {
      const text = await this.gh.downloadArtifact(run.id, name);
      if (text === null) throw new MissingEvidenceError(`artifact ${name} of ${run.url} is gone`);
      out.push({ name, text });
    }
    return out;
  }

  /** One retry at most: for no result, and for a test failure when the request asks. */
  private async runWithRetry(request: RunRequest): Promise<RunResult> {
    const first = await this.runOnce(request);
    if (first.noResult || (request.retryOnTestFailure === true && first.testFailed)) {
      return this.runOnce({ ...request, label: `${request.label}/retry-1` }, request);
    }
    return first;
  }

  private async runOnce(request: RunRequest, original: RunRequest = request): Promise<RunResult> {
    const started = await this.ensureRun(request);
    let run = started;
    while (run.status !== "completed") {
      await this.opt.sleep(this.opt.pollMs);
      run = await this.gh.getRun(started.id);
    }
    const jobs = await this.gh.listJobs(run.id);
    const reason = noResultReason(run.conclusion, jobs);
    const noResult = reason !== null;
    return { request: original, run, jobs, noResult, noResultReason: reason, testFailed: !noResult && hasTestFailure(jobs) };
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
    let since = Number(this.opt.intents.get(key));
    for (;;) {
      const found = await this.gh.findRunByLabel(request.label);
      if (found !== null) return found;
      if (this.opt.now() - since > this.opt.visibleWithinMs) {
        // Dispatched, but never showed up in the (cached) list: read it fresh once more before dispatching again.
        const fresh = await this.gh.findRunByLabel(request.label, { fresh: true });
        if (fresh !== null) return fresh;
        // Still none: dispatch once more, and start the wait again from now.
        since = this.opt.now();
        this.opt.intents.set(key, String(since));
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
