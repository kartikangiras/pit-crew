import { git } from "../git.ts";
import type { Evidence, GateResult, GitHubPort, JobInfo, PullRequest, RunInfo } from "../types.ts";
import { readJson, writeJsonAtomic } from "../util.ts";

export interface FakeJobPlan {
  name: string;
  waitMs: number;
  durationMs: number;
  cpu: string;
  /** Artifact suffix, such as `oracle-node-22-linux`; the fake uploads `coverage-<it>` and `evidence-<it>`. */
  artifact?: string;
  passed?: { file: string; name: string }[];
  lcov?: string;
  conclusion?: "success" | "failure" | "cancelled";
  /** The first step that failed, such as `pnpm run test:ci` or `Pull image`. */
  failedStep?: string;
}

export interface FakeRunPlan {
  conclusion: "success" | "failure" | "cancelled";
  jobs: FakeJobPlan[];
}

export interface RunContext {
  ref: string;
  only: string;
  label: string;
  /** A file at the run's ref, or null. */
  readFile(path: string): Promise<string | null>;
}

export interface FakeGitHubOptions {
  /** The bare repository that stands for the fork. */
  remote: string;
  statePath: string;
  plan(context: RunContext): Promise<FakeRunPlan> | FakeRunPlan;
  /** The gate for a pull request head; `pending` is returned once first. */
  gate?(context: { head: string; readFile(path: string): Promise<string | null> }): Promise<GateResult> | GateResult;
  /** How long after a dispatch the run shows up in the list, as on GitHub. */
  visibleAfterMs?: number;
}

interface FakeRun extends RunInfo {
  plan: FakeRunPlan;
  polls: number;
  dispatchedAtMs: number;
  startedAtMs: number;
}

interface World {
  nextRunId: number;
  nextPr: number;
  runs: FakeRun[];
  prs: PullRequest[];
  gatePolls: Record<string, number>;
  /** Everything that happened, so a test can see that nothing was done twice. */
  events: string[];
  dispatches: { label: string; only: string; ref: string }[];
  /** Comment bodies by pull request number. */
  comments?: Record<string, string[]>;
  /** Numbers of the pull requests that were closed without a merge. */
  closed?: number[];
}

const T0 = Date.parse("2026-12-17T01:00:00Z");

/** A stand-in for GitHub that keeps its state in a file, so it survives the process being killed. */
export class FakeGitHub implements GitHubPort {
  private readonly o: FakeGitHubOptions;

  constructor(options: FakeGitHubOptions) {
    this.o = options;
  }

  private world(): World {
    return readJson<World>(this.o.statePath) ?? { nextRunId: 1000, nextPr: 1, runs: [], prs: [], gatePolls: {}, events: [], dispatches: [] };
  }
  private save(world: World): void {
    writeJsonAtomic(this.o.statePath, world);
  }

  events(): string[] {
    return this.world().events;
  }

  dispatches(): { label: string; only: string; ref: string }[] {
    return this.world().dispatches ?? [];
  }

  private readFileAt(ref: string) {
    return async (path: string): Promise<string | null> => {
      const out = await git(this.o.remote, ["show", `${ref}:${path}`], true);
      return out === "" ? null : out;
    };
  }

  async findRunByLabel(label: string): Promise<RunInfo | null> {
    const world = this.world();
    const run = world.runs.find((r) => r.label === label);
    if (!run) return null;
    if (Date.now() - run.dispatchedAtMs < (this.o.visibleAfterMs ?? 0)) return null;
    return this.info(run);
  }

  async dispatch(request: { ref: string; only: string; label: string }): Promise<void> {
    const plan = await this.o.plan({ ...request, readFile: this.readFileAt(request.ref) });
    const world = this.world();
    const id = world.nextRunId++;
    world.runs.push({
      id,
      label: request.label,
      ref: request.ref,
      url: `https://github.example/kartikangiras/typeorm/actions/runs/${id}`,
      status: "queued",
      conclusion: null,
      plan,
      polls: 0,
      dispatchedAtMs: Date.now(),
      startedAtMs: T0 + id * 1000,
    });
    world.events.push(`dispatch:${request.label}`);
    (world.dispatches ??= []).push({ label: request.label, only: request.only, ref: request.ref });
    this.save(world);
  }

  private info(run: FakeRun): RunInfo {
    const { id, label, url, ref, status, conclusion } = run;
    return { id, label, url, ref, status, conclusion };
  }

  async getRun(id: number): Promise<RunInfo> {
    const world = this.world();
    const run = world.runs.find((r) => r.id === id);
    if (!run) throw new Error(`no run ${id}`);
    run.polls += 1;
    run.status = run.polls === 1 ? "queued" : run.polls === 2 ? "in_progress" : "completed";
    run.conclusion = run.status === "completed" ? run.plan.conclusion : null;
    this.save(world);
    return this.info(run);
  }

  async listJobs(runId: number): Promise<JobInfo[]> {
    const run = this.world().runs.find((r) => r.id === runId);
    if (!run) throw new Error(`no run ${runId}`);
    return run.plan.jobs.map((job) => {
      const created = run.startedAtMs;
      const started = created + job.waitMs;
      return {
        name: job.name,
        createdAt: new Date(created).toISOString(),
        startedAt: job.conclusion === "cancelled" ? null : new Date(started).toISOString(),
        completedAt: new Date(started + job.durationMs).toISOString(),
        conclusion: job.conclusion ?? "success",
        failedStep: job.failedStep ?? null,
      };
    });
  }

  private artifacts(runId: number): Map<string, string> {
    const run = this.world().runs.find((r) => r.id === runId);
    const out = new Map<string, string>();
    for (const job of run?.plan.jobs ?? []) {
      if (!job.artifact) continue;
      const evidence: Evidence = { cpu: job.cpu, passed: job.passed ?? [] };
      out.set(`evidence-${job.artifact}`, JSON.stringify(evidence));
      out.set(`coverage-${job.artifact}`, job.lcov ?? "");
    }
    return out;
  }

  async listArtifacts(runId: number): Promise<string[]> {
    return [...this.artifacts(runId).keys()];
  }

  async downloadArtifact(runId: number, artifact: string): Promise<string | null> {
    return this.artifacts(runId).get(artifact) ?? null;
  }

  async findPullRequest(head: string): Promise<PullRequest | null> {
    return this.world().prs.find((pr) => pr.head === head) ?? null;
  }

  async createPullRequest(request: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const world = this.world();
    const number = world.nextPr++;
    const pr: PullRequest = { number, url: `https://github.example/kartikangiras/typeorm/pull/${number}`, head: request.head, base: request.base, merged: false };
    world.prs.push(pr);
    world.events.push(`create-pr:${request.head}`);
    this.save(world);
    return pr;
  }

  async getGate(prNumber: number): Promise<GateResult> {
    const world = this.world();
    const pr = world.prs.find((p) => p.number === prNumber);
    if (!pr) throw new Error(`no pull request ${prNumber}`);
    const sha = (await git(this.o.remote, ["rev-parse", pr.head])).trim();
    const key = `${prNumber}:${sha}`;
    world.gatePolls[key] = (world.gatePolls[key] ?? 0) + 1;
    this.save(world);
    if (world.gatePolls[key] === 1) return { state: "pending", findings: [] };
    return (await this.o.gate?.({ head: pr.head, readFile: this.readFileAt(pr.head) })) ?? { state: "success", findings: [] };
  }

  async mergePullRequest(prNumber: number): Promise<void> {
    const world = this.world();
    const pr = world.prs.find((p) => p.number === prNumber);
    if (!pr) throw new Error(`no pull request ${prNumber}`);
    if (pr.merged) throw new Error(`pull request ${prNumber} is already merged`);
    const sha = (await git(this.o.remote, ["rev-parse", pr.head])).trim();
    await git(this.o.remote, ["merge-base", "--is-ancestor", pr.base, sha]);
    await git(this.o.remote, ["update-ref", `refs/heads/${pr.base}`, sha]);
    pr.merged = true;
    world.events.push(`merge:${pr.head}`);
    this.save(world);
  }

  async listComments(prNumber: number): Promise<string[]> {
    return [...(this.world().comments?.[String(prNumber)] ?? [])];
  }

  async postComment(prNumber: number, body: string): Promise<void> {
    const world = this.world();
    const pr = world.prs.find((p) => p.number === prNumber);
    if (!pr) throw new Error(`no pull request ${prNumber}`);
    ((world.comments ??= {})[String(prNumber)] ??= []).push(body);
    world.events.push(`comment:${pr.head}`);
    this.save(world);
  }

  async closePullRequest(prNumber: number): Promise<void> {
    const world = this.world();
    const pr = world.prs.find((p) => p.number === prNumber);
    if (!pr) throw new Error(`no pull request ${prNumber}`);
    if (pr.merged || (world.closed ?? []).includes(prNumber)) return; // not open any more
    (world.closed ??= []).push(prNumber);
    world.events.push(`close:${pr.head}`);
    this.save(world);
  }

  /** Whether a pull request was closed without a merge, for the tests. */
  isClosed(prNumber: number): boolean {
    return (this.world().closed ?? []).includes(prNumber);
  }
}
