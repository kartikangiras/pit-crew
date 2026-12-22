import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Analyst, InspectorAgent } from "../src/agents.ts";
import { Experiment } from "../src/experiment.ts";
import { BUG, PICK, createHarness, defaultPlan, inspectorBreaksBuildFirst, jobTable, scriptedAgents, type Harness } from "../src/fakes/harness.ts";
import type { FakeRunPlan, RunContext } from "../src/fakes/github.ts";
import { git } from "../src/git.ts";
import { MIN_USABLE, failedInTests, judgeRound, runsPerSide, type Sample } from "../src/timekeeper/rules.ts";
import { applyModifications, estimateChange, simulateStage } from "../src/timekeeper/calculator.ts";
import { partOfArtifact, partOfJob, targetFor } from "../src/targets.ts";
import { runExperiment } from "../src/workflow.ts";
import { formatDuration, readJson } from "../src/util.ts";

const roots: string[] = [];
afterEach(() => {
  inspectorBreaksBuildFirst(false);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function build(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(options);
  roots.push(h.root);
  return h;
}
const run = (h: Harness, id = "exp-001") => runExperiment(new Experiment(h.deps), h.runDir, id, () => h.store.load(id));
const timing = (h: Harness, round: number) => h.gh.dispatches().filter((d) => d.label.startsWith(`exp-001/time-${round}/`));

describe("1. finding jobs and artifacts by database and Node version", () => {
  it("matches GitHub's names, with an optional part number", () => {
    const t = targetFor("oracle", 22);
    const job = new RegExp(t.jobRegex);
    expect(job.test("tests-linux (22) / oracle")).toBe(true);
    expect(job.test("tests-linux (22) / oracle (2)")).toBe(true);
    expect(job.test("tests-linux (26) / oracle")).toBe(false);
    expect(job.test("tests-linux (22) / oracle-thing")).toBe(false);
    expect(job.test("tests-linux (22) / sap")).toBe(false);
    for (const kind of ["evidence", "coverage"] as const) {
      const re = new RegExp(kind === "evidence" ? t.evidenceRegex : t.coverageRegex);
      expect(re.test(`${kind}-oracle-node-22-linux`)).toBe(true);
      expect(re.test(`${kind}-oracle-1-node-22-linux`)).toBe(true);
      expect(re.test(`${kind}-oracle-2-node-26-linux`)).toBe(false);
      expect(re.test(`${kind}-sap-node-22-linux`)).toBe(false);
    }
    expect(t.only).toBe("oracle-22");
    expect(partOfJob("tests-linux (22) / oracle (2)")).toBe(2);
    expect(partOfJob("tests-linux (22) / oracle")).toBe(0);
    expect(partOfArtifact("evidence-oracle-2-node-22-linux")).toBe(2);
    expect(partOfArtifact("evidence-oracle-node-22-linux")).toBe(0);
  });
  it("works out the driver folder in plain code", () => {
    expect(targetFor("oracle", 22).driverDir).toBe("src/driver/oracle");
    expect(targetFor("mssql", 22).driverDir).toBe("src/driver/sqlserver");
    expect(targetFor("mariadb", 26).driverDir).toBe("src/driver/mysql");
  });
  it("times a split whose parts have the part number before node, on different CPUs, with a bounded number of runs", async () => {
    const h = await build({ plan: defaultPlan({ cpuFor: (label) => `CPU-${label.length % 4}` }) });
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(timing(h, 1)).toHaveLength(12); // 6 a side, never more
    expect(timing(h, 2)).toHaveLength(12);
  });
  it("reports a successful run that has no evidence file instead of skipping it", async () => {
    const base = defaultPlan();
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      if (ctx.ref !== "master") for (const job of p.jobs) delete job.artifact;
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.verdictReason).toMatch(/evidence/);
    expect(timing(h, 1).length).toBeLessThanOrEqual(12);
  });
  it("reports a successful run with no job matching the target instead of throwing a TypeError", async () => {
    const base = defaultPlan();
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      if (ctx.ref !== "master") for (const job of p.jobs) job.name = `unrelated-job (${job.name})`;
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.verdictReason).toMatch(/no job matching/);
    expect(timing(h, 1).length).toBeLessThanOrEqual(12);
  });
  it("times the slowest part when a later part is slower than the first", async () => {
    const base = defaultPlan();
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      for (const job of p.jobs) if (job.name.endsWith("oracle (2)")) job.durationMs += 60_000;
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(timing(h, 1)).toHaveLength(12);
  });
});

describe("2. Tirion's result file", () => {
  it("is read in the shape the real Tirion writes", async () => {
    const h = await build();
    const outcome = await h.mechanic.run({ sessionId: "shape-ok", prompt: "x", cwd: h.deps.checkout.dir() });
    expect(outcome).toMatchObject({ ok: true, problem: null, costMicros: 72_000 });
  });
  it("hands a completed run with denials to a person", async () => {
    const h = await build({ flags: { deny: true } });
    expect(await h.mechanic.run({ sessionId: "shape-deny", prompt: "x", cwd: h.deps.checkout.dir() })).toMatchObject({ ok: false, problem: expect.stringContaining("denied") });
  });
  it("does not take a launch refused for a running session as the answer, and waits for the real result", async () => {
    // No timer decides the order: the session works until the test releases it, and the test waits for the events it needs.
    const hold = join(tmpdir(), `pitcrew-hold-${process.pid}-${Date.now()}`);
    const h = await build({ tirionHoldFile: hold });
    const cwd = h.deps.checkout.dir();
    const resultFile = h.mechanic.resultFile("twice");
    const until = async (what: () => boolean) => {
      for (let i = 0; i < 4000 && !what(); i++) await new Promise((r) => setTimeout(r, 5));
      expect(what()).toBe(true);
    };
    const first = h.mechanic.run({ sessionId: "twice", prompt: "x", cwd });
    await until(() => h.tirion.sessionLog().some((e) => e.sessionId === "twice" && e.type === "start")); // it is running, and held
    const second = h.mechanic.run({ sessionId: "twice", prompt: "x", cwd });
    // The refused launch wrote its own result file over the path: exit_code 1, "failed". The session is still running.
    await until(() => readJson<{ exit_code?: number }>(resultFile)?.exit_code === 1);
    expect(h.tirion.sessionLog().filter((e) => e.sessionId === "twice" && e.type === "finish")).toHaveLength(0);
    writeFileSync(hold, "go"); // the real result is written now, and both Mechanics see it
    const [a, b] = await Promise.all([first, second]);
    rmSync(hold, { force: true });
    expect(a.ok && b.ok).toBe(true);
    expect(h.tirion.sessionLog().filter((e) => e.sessionId === "twice" && e.type !== "finish")).toHaveLength(1);
    expect(a.costMicros).toBe(72_000);
  });
});

describe("3. the timing round", () => {
  const s = (side: "old" | "new", cpu: string, durationMs: number): Sample => ({ side, cpu, durationMs, runUrl: "u" });
  it("starts MAX_JOBS divided by the jobs of one old and one new run, at most 10", () => {
    expect(runsPerSide(20, 1, 1)).toBe(10);
    expect(runsPerSide(20, 1, 2)).toBe(6);
    expect(runsPerSide(20, 2, 4)).toBe(3);
    expect(runsPerSide(40, 1, 1)).toBe(10);
    expect(runsPerSide(20, 30, 30)).toBe(1);
  });
  it("compares on the CPU with the most runs when one has three on each side", () => {
    const d = judgeRound([
      ...[100, 100, 100, 100].map((x) => s("old", "A", x)),
      ...[70, 70, 70, 70].map((x) => s("new", "A", x)),
      s("old", "B", 1), s("new", "C", 999),
    ]);
    expect(d).toMatchObject({ status: "decided", cpu: "A", fasterEnough: true });
  });
  it("compares all the runs when no CPU has three on each side", () => {
    const d = judgeRound([
      s("old", "A", 100), s("old", "B", 100), s("old", "C", 100),
      s("new", "D", 60), s("new", "E", 60), s("new", "F", 60),
    ]);
    expect(d).toMatchObject({ status: "decided", cpu: null, oldMedianMs: 100, newMedianMs: 60, fasterEnough: true });
  });
  it("never asks for more runs; fewer than three usable on a side is a matter for a person", () => {
    expect(MIN_USABLE).toBe(3);
    expect(judgeRound([s("old", "A", 1), s("old", "A", 1), s("new", "A", 1), s("new", "A", 1), s("new", "A", 1)]).status).toBe("too_few");
    expect(judgeRound([]).status).toBe("too_few");
  });
  it("needs 10% in the round", () => {
    const d = judgeRound([...[100, 100, 100].map((x) => s("old", "A", x)), ...[95, 95, 95].map((x) => s("new", "A", x))]);
    expect(d).toMatchObject({ status: "decided", fasterEnough: false });
  });
  it("gives YOUR_CALL when too few runs are usable", async () => {
    const base = defaultPlan();
    // Old runs on master fail before their tests on all but two labels.
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      if (ctx.ref === "master" && !/old-[12]\b/.test(ctx.label)) {
        p.conclusion = "failure";
        for (const j of p.jobs) Object.assign(j, { conclusion: "failure", failedStep: "Pull image" });
      }
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.verdictReason).toContain("usable");
  });
});

describe("4. leftovers of an earlier branch", () => {
  it("throws away uncommitted files before moving to another branch, and keeps them on the same one", async () => {
    const h = await build();
    const dir = h.deps.checkout.dir();
    await h.deps.checkout.prepareBranch("pit-crew/exp-001", "master");
    writeFileSync(join(dir, "half-done.txt"), "x");
    writeFileSync(join(dir, "README.md"), "edited\n");
    await h.deps.checkout.prepareBranch("pit-crew/exp-001", "master"); // same branch: Tirion may be working here
    expect(existsSync(join(dir, "half-done.txt"))).toBe(true);
    await h.deps.checkout.prepareBranch("pit-crew/exp-002", "master");
    expect(existsSync(join(dir, "half-done.txt"))).toBe(false);
    expect((await git(dir, ["status", "--porcelain"])).trim()).toBe("");
    expect((await git(dir, ["show", "HEAD:README.md"])).trim()).toBe("fork");
    expect(await h.deps.checkout.commitAndPush("pit-crew/exp-002", "m")).toBe(false); // nothing leaked into exp-002
  });
});

describe("5. which step failed", () => {
  const job = (failedStep: string | null) => ({ name: "n", createdAt: "", startedAt: "", completedAt: "", conclusion: "failure", failedStep });
  it("knows the test step", () => {
    expect(failedInTests(job("Run pnpm run test:ci"))).toBe(true);
    expect(failedInTests(job("npx mocha --bail"))).toBe(true);
    expect(failedInTests(job("Pull image"))).toBe(false);
    expect(failedInTests(job(null))).toBe(false);
  });
  const planWith = (fail: (ctx: RunContext) => { step: string } | null) => async (ctx: RunContext): Promise<FakeRunPlan> => {
    const p = await defaultPlan()(ctx);
    const failure = fail(ctx);
    if (failure) {
      p.conclusion = "failure";
      for (const j of p.jobs) Object.assign(j, { conclusion: "failure", failedStep: failure.step });
    }
    return p;
  };
  it("retries a run that failed before its tests, once, and still keeps a good idea", async () => {
    const h = await build({ plan: planWith((c) => (c.label === "exp-001/time-1/old-1" ? { step: "Pull image" } : null)) });
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(h.gh.dispatches().filter((d) => d.label.startsWith("exp-001/time-1/old-1"))).toHaveLength(2);
  });
  it("runs a new version that fails its tests once more, and keeps it if the second run passes", async () => {
    const h = await build({ plan: planWith((c) => (c.label === "exp-001/time-1/new-1" ? { step: "Run pnpm run test:ci" } : null)) });
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(h.gh.dispatches().filter((d) => d.label.startsWith("exp-001/time-1/new-1")).map((d) => d.label)).toEqual(["exp-001/time-1/new-1", "exp-001/time-1/new-1/retry-1"]);
  });
  it("throws the idea out only when the new version fails its tests twice", async () => {
    const h = await build({ plan: planWith((c) => (c.label.startsWith("exp-001/time-1/new-1") ? { step: "Run pnpm run test:ci" } : null)) });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    expect(record.verdictReason).toContain("fails its tests");
  });
  it("does not count a planted bug that only breaks the build; asks for a different bug once", async () => {
    inspectorBreaksBuildFirst(true);
    const h = await build();
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(h.gh.dispatches().filter((d) => d.label.startsWith("exp-001/plant")).map((d) => d.label).sort()).toEqual(["exp-001/plant", "exp-001/plant-2", "exp-001/plant/retry-1"]); // the build failure is retried once as "no result", then a different bug is asked for
  });
  it("hands a bug that never reaches the tests to a person after the second try", async () => {
    const model = functionModel({
      id: "always-nocompile",
      respond: (request) => (JSON.stringify(request.messages[0]).includes("Inspector") ? JSON.stringify({ ...BUG, instruction: `${BUG.instruction} NOCOMPILE` }) : JSON.stringify(PICK)),
    });
    const h = await build();
    h.deps.analyst = new Analyst({ id: model.id, providers: [model] });
    h.deps.inspector = new InspectorAgent({ id: model.id, providers: [model] });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.verdictReason).toContain("planted bug");
  });
});

describe("6. the crew as its own process", () => {
  it("does not exit silently while waiting for the stand-in Tirion", async () => {
    const script = join(import.meta.dirname, "launch-once.ts");
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("exit 0");
    expect(result.status).toBe(0);
  });
});

describe("7. start order", () => {
  const stage = (mods: Parameters<typeof applyModifications>[1]) => simulateStage(applyModifications(jobTable(), mods), { trials: 600 });
  const split = { match: "oracle|sap", split: 2 }; // start-up repeated per part = what the job spends outside its tests
  const slowStart = { match: "^(?!.*(oracle|sap|mssql|cockroachdb|spanner))", readyAfterMs: 60_000, delayVia: "needs" as const }; // a delay is made through needs: on a timer job
  it("estimates a start-order idea as faster than no change", () => {
    const none = simulateStage(jobTable(), { trials: 600 });
    const after = stage([split]);
    const ordered = stage([split, slowStart]);
    console.log(`calculator: none ${formatDuration(none)}, split ${formatDuration(after)}, split + start order ${formatDuration(ordered)}`);
    expect(after).toBeLessThan(none);
    expect(ordered).toBeLessThan(after);
    expect(after).toBeGreaterThan(10 * 60_000 + 30_000); // the brief: 10m57s for both splits
    expect(after).toBeLessThan(11 * 60_000 + 15_000);
    expect(ordered).toBeGreaterThan(8 * 60_000 + 20_000);
    expect(ordered).toBeLessThan(9 * 60_000 + 20_000);
  });
  it("lets a pipeline idea through the Analyst's calculator check and rejects one that changes nothing", async () => {
    const good = { ...PICK, kind: "pipeline", modification: { ...slowStart, split: 1 } };
    const goodModel = functionModel({ id: "m1", respond: () => JSON.stringify({ ...good, modification: { match: slowStart.match, readyAfterMs: 60_000, delayVia: "needs" } }) });
    const base = jobTable();
    const withSplit = applyModifications(base, [split]);
    const pitch = await new Analyst({ id: goodModel.id, providers: [goodModel] }).pick({ jobs: withSplit, backlog: [], history: [] });
    expect(pitch?.pick.kind).toBe("pipeline");
    expect(pitch!.estimateMs).toBeLessThan(pitch!.baselineMs);
    const useless = functionModel({ id: "m2", respond: () => JSON.stringify({ ...good, modification: { match: "no-such-job", readyAfterMs: 60_000, delayVia: "needs" } }) });
    expect(await new Analyst({ id: useless.id, providers: [useless] }).pick({ jobs: base, backlog: [], history: [] })).toBeNull();
    expect(estimateChange(base, [slowStart]).estimateMs).toBeLessThan(estimateChange(base, []).estimateMs);
  });
});

describe("8. the Analyst sees the jobs", () => {
  it("has every job's time and its tests-only time in its prompt", async () => {
    const model = functionModel({ id: "peek", respond: () => JSON.stringify(PICK) });
    await new Analyst({ id: model.id, providers: [model] }).pick({ jobs: jobTable(), backlog: [], history: [] });
    const prompt = JSON.stringify(model.requests[0]!.messages);
    expect(prompt).toContain("tests-linux (22) / oracle: 10m23s in all, 8m52s of tests");
    expect(prompt).toContain("tests-linux (22) / sap: 10m23s in all, 6m17s of tests");
  });
});

describe("9. both Node versions", () => {
  it("times Node 22 in round 1 and Node 26 in round 2, and checks tests and coverage in both", async () => {
    const h = await build();
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(new Set(timing(h, 1).map((d) => d.only))).toEqual(new Set(["oracle-22"]));
    expect(new Set(timing(h, 2).map((d) => d.only))).toEqual(new Set(["oracle-26"]));
    expect(record.inspection!.checks.map((c) => c.name)).toEqual([
      "same-tests-passed (node 22)",
      "same-code-covered (node 22)",
      "diff-clean",
      "planted-bug-caught",
      "same-tests-passed (node 26)",
      "same-code-covered (node 26)",
    ]);
  });
  it("throws out a change that cheats only on Node 26", async () => {
    const base = defaultPlan();
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      if (ctx.ref !== "master" && ctx.only.endsWith("-26")) for (const j of p.jobs) j.passed = [];
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    const failed = record.inspection!.checks.filter((c) => !c.pass).map((c) => c.name);
    expect(failed).toContain("same-tests-passed (node 26)");
    expect(failed).not.toContain("same-tests-passed (node 22)");
    expect(h.gh.events().some((e) => e.startsWith("merge:"))).toBe(false);
  });
});

describe("10. our own CI", () => {
  const ci = () => execFileSync("cat", [join(import.meta.dirname, "../.github/workflows/ci.yml")], { encoding: "utf8" });
  it("pins every action to a full commit SHA and reads only", () => {
    const uses = [...ci().matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    expect(ci()).toMatch(/permissions:\n\s+contents: read/);
    expect(ci()).not.toContain("quality-gate-action");
  });
  it("waits for the quality gate in the scan, scans .github, and excludes nothing from coverage", () => {
    const sonar = execFileSync("cat", [join(import.meta.dirname, "../sonar-project.properties")], { encoding: "utf8" });
    expect(sonar).toContain("sonar.qualitygate.wait=true");
    expect(sonar).toMatch(/sonar\.sources=.*\.github/);
    expect(sonar).not.toContain("coverage.exclusions");
    const vitest = execFileSync("cat", [join(import.meta.dirname, "../vitest.config.ts")], { encoding: "utf8" });
    expect(vitest).not.toMatch(/exclude:\s*\[\s*"src/); // nothing of ours is left out of coverage
  });
});

void mkdirSync;
void scriptedAgents;
