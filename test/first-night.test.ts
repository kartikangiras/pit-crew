import { readFileSync, rmSync } from "node:fs";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentModel } from "../src/agents.ts";
import { Experiment } from "../src/experiment.ts";
import { BUG, PICK, createHarness, defaultPlan, type Harness } from "../src/fakes/harness.ts";
import type { FakeJobPlan, FakeRunPlan, RunContext } from "../src/fakes/github.ts";
import { hasTestFailure, isNoResult, noResultReason } from "../src/timekeeper/rules.ts";
import { Timekeeper } from "../src/timekeeper/timekeeper.ts";
import type { GitHubPort, JobInfo } from "../src/types.ts";
import { runExperiment } from "../src/workflow.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MOCHA_1 = "Run pnpm exec c8 mocha --bail --config .mocharc.1.json";
const MOCHA_2 = "Run pnpm exec c8 mocha --bail --config .mocharc.2.json";
const EXIT_STEP = 'Run exit "$EXIT_CODE"';

/**
 * The jobs of https://github.com/kartikangiras/typeorm/actions/runs/50657453304: 34 jobs, mostly skipped (named as TypeORM's
 * workflow names its jobs, from the 13 real runs in test/data), the two Oracle parts failed in the mocha step, and the summary
 * job `all-passed` failed in `Run exit "$EXIT_CODE"`. The saved records keep only the run's URL, so the list is rebuilt from that.
 */
function realRunJobs(): JobInfo[] {
  const fixture = JSON.parse(readFileSync(new URL("./data/typeorm-13-runs.json", import.meta.url), "utf8")) as { runs: { jobs: { name: string }[] }[] };
  const names = fixture.runs[0]!.jobs.map((job) => job.name).filter((name) => !/oracle/.test(name) && name !== "all-passed");
  const at = "2026-12-20T17:47:08Z";
  const skipped: JobInfo[] = names.slice(0, 31).map((name) => ({ name, createdAt: at, startedAt: at, completedAt: at, conclusion: "skipped", failedStep: null }));
  const failed = (name: string, step: string, seconds: number): JobInfo => ({ name, createdAt: at, startedAt: "2026-12-20T18:09:10Z", completedAt: `2026-12-20T18:${String(9 + Math.floor(seconds / 60)).padStart(2, "0")}:${String(10 + (seconds % 60)).padStart(2, "0")}Z`, conclusion: "failure", failedStep: step });
  return [...skipped, failed("tests-linux (22) / oracle (1)", MOCHA_1, 200), failed("tests-linux (22) / oracle (2)", MOCHA_2, 190), failed("all-passed", EXIT_STEP, 4)];
}

describe("a planted bug that was caught, when TypeORM's all-passed job fails too", () => {
  it("is a test failure, not a run with no result (the real job list of run 50657453304)", () => {
    const jobs = realRunJobs();
    expect(jobs).toHaveLength(34);
    expect(jobs.filter((job) => job.conclusion === "skipped")).toHaveLength(31);
    expect(noResultReason("failure", jobs)).toBeNull();
    expect(isNoResult("failure", jobs)).toBe(false);
    expect(hasTestFailure(jobs)).toBe(true);
  });
  it("still counts when all-passed is the only failure", () => {
    const jobs = realRunJobs().map((job) => (job.name.startsWith("tests-linux") ? { ...job, conclusion: "success", failedStep: null } : job));
    expect(noResultReason("failure", jobs)).toBe(`job "all-passed" failed outside the tests, at step "${EXIT_STEP}"`);
    expect(isNoResult("failure", jobs)).toBe(true);
    expect(hasTestFailure(jobs)).toBe(false);
  });
  it("does not hide another job that failed outside its tests, and names that one", () => {
    const jobs = realRunJobs().map((job) => (job.name === "tests-linux (22) / oracle (2)" ? { ...job, failedStep: "Pull image" } : job));
    expect(noResultReason("failure", jobs)).toBe('job "tests-linux (22) / oracle (2)" failed outside the tests, at step "Pull image"');
    expect(isNoResult("failure", jobs)).toBe(true);
    // An unknown step is said so.
    const unknown = realRunJobs().map((job) => (job.name === "tests-linux (22) / oracle (1)" ? { ...job, failedStep: null } : job));
    expect(noResultReason("failure", unknown)).toBe('job "tests-linux (22) / oracle (1)" failed outside the tests, at step "unknown"');
  });
  it("says why a cancelled, timed out or unstarted run is no result, and nothing for a good one", () => {
    const jobs = realRunJobs();
    expect(noResultReason("cancelled", jobs)).toBe("the run was cancelled");
    expect(noResultReason("timed_out", jobs)).toBe("the run was timed out");
    expect(noResultReason("failure", [{ ...jobs[0]!, conclusion: "cancelled" }])).toBe(`job "${jobs[0]!.name}" was cancelled`);
    expect(noResultReason("failure", [{ ...jobs[0]!, conclusion: "success", startedAt: null }])).toBe(`job "${jobs[0]!.name}" never started`);
    expect(noResultReason("success", [{ ...jobs[0]!, conclusion: "success" }])).toBeNull();
  });
  it("gives the Timekeeper a result that is a test failure, without a second run", async () => {
    const jobs = realRunJobs();
    const run = { id: 50657453304, label: "exp-1/plant", url: "https://github.com/kartikangiras/typeorm/actions/runs/50657453304", ref: "b", status: "completed", conclusion: "failure" } as const;
    const dispatched: string[] = [];
    const gh = { findRunByLabel: async () => run, dispatch: async (r: { label: string }) => void dispatched.push(r.label), getRun: async () => run, listJobs: async () => jobs } as unknown as GitHubPort;
    const intents = new Map<string, string>();
    const tk = new Timekeeper(gh, { maxJobs: 20, intents: { get: (k) => intents.get(k), set: (k, v) => void intents.set(k, v) }, pollMs: 0, sleep: async () => {} });
    const [result] = await tk.runMany([{ ref: "b", only: "oracle-22", label: "exp-1/plant", jobs: 2 }]);
    expect(result).toMatchObject({ noResult: false, noResultReason: null, testFailed: true });
    expect(dispatched).toEqual([]);
  });
});

async function build(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(options);
  roots.push(h.root);
  return h;
}
const run = (h: Harness, id = "exp-001") => runExperiment(new Experiment(h.deps), h.runDir, id, () => h.store.load(id));

/** A plan that changes the runs whose label starts with `prefix`. */
const planWith = (prefix: string, change: (plan: FakeRunPlan, context: RunContext) => void) => {
  const base = defaultPlan();
  return async (context: RunContext): Promise<FakeRunPlan> => {
    const plan = await base(context);
    if (context.label.startsWith(prefix)) change(plan, context);
    return plan;
  };
};

/** An Inspector that always describes this bug, and the prompts it was given; the Analyst picks `pick`. */
function agents(bug: object, pick: object = PICK): { model: AgentModel; inspectorPrompts: string[] } {
  const inspectorPrompts: string[] = [];
  const model = functionModel({
    id: "first-night",
    respond: (request) => {
      if (JSON.stringify(request.messages[0]).includes("Inspector")) {
        inspectorPrompts.push(JSON.stringify(request.messages));
        return JSON.stringify(bug);
      }
      return JSON.stringify(pick);
    },
  });
  return { model: { id: model.id, providers: [model] }, inspectorPrompts };
}

describe("an experiment whose planted bug was caught while all-passed failed too", () => {
  it("is kept: the bug counts as caught and no second run is dispatched for it", async () => {
    const plan = planWith("exp-001/plant", (p) => {
      for (const job of p.jobs) if (job.failedStep) job.failedStep = MOCHA_1;
      p.jobs.push({ name: "all-passed", waitMs: 1000, durationMs: 4000, cpu: "CPU-A", conclusion: "failure", failedStep: EXIT_STEP } satisfies FakeJobPlan);
    });
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(record.inspection?.checks.find((c) => c.name === "planted-bug-caught")).toMatchObject({ pass: true });
    const events = h.gh.events();
    expect(events.filter((e) => e.startsWith("dispatch:exp-001/plant"))).toEqual(["dispatch:exp-001/plant"]);
  });
});

describe("a planted bug whose run really is no result", () => {
  const description = "The second part never runs the connection tests. Every test of the Oracle driver that opens a connection is skipped by the new shard filter, so a broken connection option would stay green. The Mechanic should make the driver ignore its connection options in one place.";
  const bug = { ...BUG, description };

  it("names each bug by its file and a short summary, and the job and step that stopped its run; the full text stays in the record and the prompt", async () => {
    const plan = planWith("exp-001/plant", (p) => {
      for (const job of p.jobs) {
        job.conclusion = "failure";
        job.failedStep = "Set up Oracle container";
      }
    });
    const { model, inspectorPrompts } = agents(bug);
    const h = await build({ plan, model });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    const check = record.inspection!.checks.find((c) => c.name === "planted-bug-caught")!;
    const urls = [...check.detail.matchAll(/https:\/\/github\.example\/\S+?\/runs\/\d+/g)].map((m) => m[0]);
    expect(urls).toHaveLength(2);
    const one = `${BUG.file}: The second part never runs the connection tests. (job "tests-linux (22) / oracle (1)" failed outside the tests, at step "Set up Oracle container"; ${urls[0]})`;
    const two = `${BUG.file}: The second part never runs the connection tests. (job "tests-linux (22) / oracle (1)" failed outside the tests, at step "Set up Oracle container"; ${urls[1]})`;
    expect(check.detail).toBe(`neither planted bug reached the test step: ${one}; ${two}`);
    expect(check.detail).not.toContain("shard filter");
    expect(check.detail.length).toBeLessThan(700);
    expect(record.verdictReason).toBe(`no planted bug reached the test step: ${check.detail}`);
    // The full description is where it was before.
    expect(record.inspection!.bug!.description).toBe(description);
    expect(inspectorPrompts).toHaveLength(2);
    expect(inspectorPrompts[1]).toContain("shard filter");
    expect(inspectorPrompts[1]).toContain('(job \\"tests-linux (22) / oracle (1)\\" failed outside the tests, at step \\"Set up Oracle container\\")');
    const events = h.gh.events();
    expect(events.filter((e) => e.startsWith("dispatch:exp-001/plant"))).toEqual(["dispatch:exp-001/plant", "dispatch:exp-001/plant/retry-1", "dispatch:exp-001/plant-2", "dispatch:exp-001/plant-2/retry-1"]);
  });
});

describe("a pipeline experiment", () => {
  const pipelinePick = { ...PICK, kind: "pipeline", modification: { match: "oracle", split: 2 } };

  it("makes its own whole-pipeline run of master, as the Inspector's old side, instead of reading the baseline's", async () => {
    const { model } = agents(BUG, pipelinePick);
    const h = await build({ model });
    h.deps.config.baselineRunIds = () => [424242]; // a run whose coverage has expired: must not be read
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    const round = record.rounds[0]!;
    expect(round.oldRunIds).toHaveLength(1);
    expect(round.oldRunIds).not.toContain(424242);
    expect(round.runUrls[0]).toContain(`/runs/${round.oldRunIds[0]}`);
    expect(round.runUrls).toHaveLength(4);
    // The timing judgement stays against the baseline median.
    expect(round.oldMedianMs).toBe(h.deps.config.baselineMedianMs());
    const dispatches = h.gh.dispatches();
    expect(dispatches.map((d) => d.label).filter((l) => l.startsWith("exp-001/pipeline"))).toEqual(["exp-001/pipeline-old", "exp-001/pipeline-1", "exp-001/pipeline-2", "exp-001/pipeline-3"]);
    expect(dispatches.find((d) => d.label === "exp-001/pipeline-old")).toMatchObject({ ref: "master", only: "all" });
  });
  it("is left to a person, naming the job and step, when the master run is no result even after one retry", async () => {
    const plan = planWith("exp-001/pipeline-old", (p) => {
      p.jobs[0]!.conclusion = "failure";
      p.jobs[0]!.failedStep = "Pull image";
      p.conclusion = "failure";
    });
    const { model } = agents(BUG, pipelinePick);
    const h = await build({ plan, model });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.verdictReason).toContain("the whole-pipeline run of master that the Inspector compares with gave no good result");
    expect(record.verdictReason).toContain('job "tests-linux (22) / oracle" failed outside the tests, at step "Pull image"');
    const events = h.gh.events();
    expect(events).toContain("dispatch:exp-001/pipeline-old/retry-1");
    expect(events.some((e) => e.startsWith("dispatch:exp-001/pipeline-1"))).toBe(false); // nothing of the change was timed
  });
  it("finds its master run again after a restart: the same label, one dispatch", async () => {
    const { model } = agents(BUG, pipelinePick);
    const h = await build({ model });
    await run(h);
    const again = await createHarness({ root: h.root, model });
    expect(again.gh.dispatches().filter((d) => d.label === "exp-001/pipeline-old")).toHaveLength(1);
    await run(again);
    expect(again.gh.dispatches().filter((d) => d.label === "exp-001/pipeline-old")).toHaveLength(1);
  });
});
