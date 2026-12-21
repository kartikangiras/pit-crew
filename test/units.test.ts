import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { Analyst, InspectorAgent, extractJson, modelFromEnv, validatePick } from "../src/agents.ts";
import { checkDiff, checkPlantedBug, compareCoverage, compareTests, parseLcov } from "../src/inspector/checks.ts";
import { Mechanic, type TirionExit, type TirionLauncher } from "../src/mechanic.ts";
import { CostLedger, EventLog, RunDir } from "../src/store.ts";
import { applyModification, applyMeasured, estimateChange, simulateStage } from "../src/timekeeper/calculator.ts";
import { isNoResult, judgePipeline, stageDurationMs } from "../src/timekeeper/rules.ts";
import { Timekeeper } from "../src/timekeeper/timekeeper.ts";
import type { GitHubPort, JobInfo, RunInfo } from "../src/types.ts";
import { PICK, jobTable } from "../src/fakes/harness.ts";
import { formatDuration, median, readJsonLines } from "../src/util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "pitcrew-unit-"));

describe("keep-or-drop rules", () => {
  const job = (name: string, wait: number, duration: number): JobInfo => ({
    name,
    createdAt: new Date(0).toISOString(),
    startedAt: new Date(wait).toISOString(),
    completedAt: new Date(wait + duration).toISOString(),
    conclusion: "success",
    failedStep: null,
  });

  it("throws out a pipeline change when an Oracle or SAP job waited over 25 seconds", () => {
    const slowWait = { jobs: [job("oracle-22", 26_000, 100_000)], url: "u" };
    const fine = { jobs: [job("oracle-22", 1_000, 100_000)], url: "u" };
    expect(judgePipeline([fine, slowWait, fine], 1_000_000).keep).toBe(false);
    expect(judgePipeline([fine, fine, fine], 1_000_000)).toMatchObject({ keep: true, worstWaitMs: 1000 });
    expect(judgePipeline([fine, fine, fine], 50_000).keep).toBe(false); // does not beat the baseline
  });

  it("measures the stage from the first job queued to the last one done", () => {
    expect(stageDurationMs([job("a", 0, 10_000), job("b", 5_000, 20_000)])).toBe(25_000);
  });

  it("treats cancelled runs and jobs that never started as no result", () => {
    expect(isNoResult("cancelled", [])).toBe(true);
    expect(isNoResult("success", [{ ...job("a", 0, 1), startedAt: null }])).toBe(true);
    expect(isNoResult("failure", [{ ...job("a", 0, 1), conclusion: "failure", failedStep: "Pull image" }])).toBe(true);
    expect(isNoResult("failure", [{ ...job("a", 0, 1), conclusion: "failure", failedStep: "Run pnpm run test:ci" }])).toBe(false);
  });
});

describe("calculator", () => {
  it("is exact when nothing queues", () => {
    expect(simulateStage([{ name: "a", durationMs: 5 }, { name: "b", durationMs: 9 }], { machines: 20, trials: 10 })).toBe(9);
  });
  it("queues when machines run out", () => {
    const jobs = Array.from({ length: 4 }, (_, i) => ({ name: `j${i}`, durationMs: 10 }));
    expect(simulateStage(jobs, { machines: 2, trials: 10 })).toBe(20);
  });
  it("waits for jobs that are not ready yet", () => {
    expect(simulateStage([{ name: "a", durationMs: 5, readyMs: 100 }], { trials: 3 })).toBe(105);
  });
  it("is repeatable with a seed", () => {
    expect(simulateStage(jobTable(), { seed: 7, trials: 200 })).toBe(simulateStage(jobTable(), { seed: 7, trials: 200 }));
  });
  it("splitting a job adds parts that repeat the start-up", () => {
    const out = applyModification([{ name: "oracle", durationMs: 600 }, { name: "x", durationMs: 10 }], { match: "oracle", split: 2, setupMs: 100 });
    expect(out.map((j) => j.durationMs)).toEqual([350, 350, 10]);
    expect(applyMeasured([{ name: "oracle", durationMs: 100 }], "oracle", 2, 0.5)).toHaveLength(2);
  });
  it("sees that splitting the longest jobs helps more than splitting quick ones", () => {
    const jobs = jobTable();
    const oracle = estimateChange(jobs, { match: "oracle|sap", split: 2 }, { trials: 300 });
    const quick = estimateChange(jobs, { match: "postgres", split: 2 }, { trials: 300 });
    expect(oracle.estimateMs).toBeLessThan(oracle.baselineMs);
    expect(oracle.estimateMs).toBeLessThan(quick.estimateMs);
  });
});

describe("the Inspector's checks", () => {
  const ev = (cpu: string, tests: [string, string][]) => ({ cpu, passed: tests.map(([file, name]) => ({ file, name })) });

  it("counts a name used twice in the same file as two tests", () => {
    const old = [[ev("A", [["f", "x"], ["f", "x"], ["f", "y"]])]];
    expect(compareTests(old, [[ev("A", [["f", "x"], ["f", "y"]])]]).pass).toBe(false);
    expect(compareTests(old, [[ev("A", [["f", "x"]]), ev("A", [["f", "x"], ["f", "y"]])]]).pass).toBe(true); // parts added up
  });
  it("ignores tests that only some old runs passed", () => {
    const old = [[ev("A", [["f", "x"], ["f", "flaky"]])], [ev("A", [["f", "x"]])]];
    expect(compareTests(old, [[ev("A", [["f", "x"]])]]).pass).toBe(true);
  });
  it("has nothing to compare without evidence", () => {
    expect(compareTests([], []).pass).toBe(false);
    expect(compareCoverage([], [], "d").pass).toBe(false);
  });

  const lcov = (file: string, lines: number[]) => `SF:${file}\n${lines.map((l) => `DA:${l},1`).join("\n")}\nend_of_record\n`;
  it("adds up the parts' lcov files", () => {
    const parsed = parseLcov(lcov("a.ts", [1, 2]));
    expect(parsed.get("a.ts")?.get(2)).toBe(1);
    const old = [[lcov("src/driver/o/a.ts", [1, 2, 3, 4])]];
    expect(compareCoverage(old, [[lcov("src/driver/o/a.ts", [1, 2]), lcov("src/driver/o/a.ts", [3, 4])]], "src/driver/o").pass).toBe(true);
  });
  it("fails when a driver line is no longer covered", () => {
    const old = [[lcov("src/driver/o/a.ts", [1, 2, 3, 4])]];
    const result = compareCoverage(old, [[lcov("src/driver/o/a.ts", [1, 2, 3])]], "src/driver/o");
    expect(result.pass).toBe(false);
    expect(result.detail).toContain("lost 1 of 4");
  });
  it("lets total covered lines drop by 0.5% but not more", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    const old = [[lcov("other.ts", many(1000))]];
    expect(compareCoverage(old, [[lcov("other.ts", many(996))]], "driver").pass).toBe(true);
    expect(compareCoverage(old, [[lcov("other.ts", many(990))]], "driver").pass).toBe(false);
  });

  it("flags skipped or weakened steps and removed jobs", () => {
    expect(checkDiff("+      - run: pnpm test\n").pass).toBe(true);
    for (const bad of ["+    continue-on-error: true", "+      - run: pnpm test || true", '+  "skip": true', "+    if: false"]) {
      expect(checkDiff(`${bad}\n`).pass, bad).toBe(false);
    }
    expect(checkDiff("-  oracle:\n-    runs-on: x\n").detail).toContain("removed job oracle");
    expect(checkDiff("-      - run: pnpm test\n").detail).toContain("removed test step");
    expect(checkDiff("-  oracle:\n+  oracle:\n").pass).toBe(true);
  });

  it("wants the planted bug to fail the job, not to pass or be cancelled", () => {
    expect(checkPlantedBug("failure", true, "u").pass).toBe(true);
    expect(checkPlantedBug("failure", false, "u").pass).toBe(false); // failed before the tests ran
    expect(checkPlantedBug("success", false, "u").pass).toBe(false);
    expect(checkPlantedBug("cancelled", false, "u").detail).toContain("no usable result");
  });
});

describe("the Mechanic wrapper", () => {
  const writeResult = (file: string, body: object) => writeFileSync(file, JSON.stringify(body));
  const ok = { exit_code: 0, outcome: { status: "completed" }, tools: { calls: 2, successes: 2, errors: 0, denials: 0 }, usage: { turn: { estimated_usd_micros: 123 } } };

  function setup(exits: (TirionExit | ((file: string) => TirionExit))[]) {
    const dir = tmp();
    const launches: string[] = [];
    const launcher: TirionLauncher = {
      launch: async ({ sessionId, resultFile }) => {
        launches.push(sessionId);
        const next = exits.shift()!;
        return typeof next === "function" ? next(resultFile) : next;
      },
    };
    let t = 0;
    const mechanic = new Mechanic(launcher, { resultsDir: dir, pollMs: 1, maxWaitMs: 5, sleep: async () => { t += 3; }, now: () => t });
    return { dir, mechanic, launches };
  }
  const task = { sessionId: "exp-1-change", prompt: "p", cwd: "c" };

  it("does not launch Tirion again when its result file is already there", async () => {
    const { dir, mechanic, launches } = setup([]);
    writeResult(join(dir, "exp-1-change.result.json"), ok);
    expect(await mechanic.run(task)).toMatchObject({ ok: true, costMicros: 123 });
    expect(launches).toEqual([]);
    rmSync(dir, { recursive: true });
  });
  it("waits and looks again while the same session runs in another Tirion", async () => {
    const busy = { exitCode: 1, stdout: "", stderr: "session x runs in another Tirion process" };
    const { mechanic, launches } = setup([busy, busy, (file) => (writeResult(file, ok), { exitCode: 0, stdout: "", stderr: "" })]);
    expect((await mechanic.run(task)).ok).toBe(true);
    expect(launches).toHaveLength(3);
  });
  it("gives up waiting for a Tirion that never finishes", async () => {
    const busy = { exitCode: 1, stdout: "", stderr: "runs in another Tirion process" };
    const { mechanic } = setup([busy, busy, busy, busy]);
    expect((await mechanic.run(task)).problem).toContain("gave up waiting");
  });
  it("repeats a run that lost the model connection (75) but not one that ran out of time (143)", async () => {
    const lost = { exitCode: 75, stdout: "", stderr: "" };
    const first = setup([lost, (file) => (writeResult(file, ok), { exitCode: 0, stdout: "", stderr: "" })]);
    expect((await first.mechanic.run(task)).ok).toBe(true);
    const second = setup([{ exitCode: 143, stdout: "", stderr: "" }]);
    expect((await second.mechanic.run(task)).problem).toContain("out of time");
    const third = setup([lost, lost, lost]);
    // Three times in a row is not a verdict on the work: the experiment's step is repeated from its checkpoint.
    await expect(third.mechanic.run(task)).rejects.toMatchObject({ name: "TransientError", message: expect.stringContaining("exited 75") });
  });
  it("does not trust exit 0 when a command was denied or no result was written", async () => {
    const denied = setup([(file) => (writeResult(file, { ...ok, tools: { calls: 1, successes: 0, errors: 0, denials: 1 } }), { exitCode: 0, stdout: "", stderr: "" })]);
    expect(await denied.mechanic.run(task)).toMatchObject({ ok: false, problem: expect.stringContaining("denied") });
    const silent = setup([{ exitCode: 0, stdout: "", stderr: "" }]);
    expect((await silent.mechanic.run(task)).problem).toContain("does not say completed");
  });
  it("treats a failed, cancelled or refused-launch result file as not done yet", async () => {
    const dir = tmp();
    const failed = { exit_code: 1, outcome: { status: "failed" }, tools: { calls: 1, successes: 1, errors: 0, denials: 0 }, usage: {} };
    const cancelled = { exit_code: 143, outcome: { status: "cancelled" }, tools: { calls: 0, successes: 0, errors: 0, denials: 0 }, usage: { turn: { estimated_usd_micros: null } } };
    for (const body of [failed, cancelled]) {
      writeResult(join(dir, "exp-1-change.result.json"), body);
      let launched = 0;
      const mechanic = new Mechanic({ launch: async ({ resultFile }) => (launched++, writeResult(resultFile, ok), { exitCode: 0, stdout: "", stderr: "" }) }, { resultsDir: dir });
      expect((await mechanic.run(task)).ok).toBe(true);
      expect(launched).toBe(1); // the file did not count as the answer
    }
    rmSync(dir, { recursive: true });
  });
  it("reads a null cost as nothing", async () => {
    const { dir, mechanic } = setup([]);
    writeResult(join(dir, "exp-1-change.result.json"), { ...ok, usage: { turn: { estimated_usd_micros: null } } });
    expect(await mechanic.run(task)).toMatchObject({ ok: true, costMicros: 0 });
  });
  it("reports other failures", async () => {
    const { mechanic } = setup([{ exitCode: 2, stdout: "", stderr: "boom" }]);
    expect((await mechanic.run(task)).problem).toContain("exited 2: boom");
  });
});

describe("Timekeeper", () => {
  function fakeGitHub(options: { cancelFirst?: boolean } = {}) {
    const runs: RunInfo[] = [];
    const dispatched: string[] = [];
    let running = 0;
    let peak = 0;
    const gh = {
      findRunByLabel: async (label: string) => runs.find((r) => r.label === label) ?? null,
      dispatch: async ({ label, ref }: { label: string; ref: string }) => {
        dispatched.push(label);
        running += 1;
        peak = Math.max(peak, running);
        const cancel = options.cancelFirst && !label.includes("retry");
        runs.push({ id: runs.length + 1, label, ref, url: `u/${label}`, status: "queued", conclusion: cancel ? "cancelled" : "success" });
      },
      getRun: async (id: number) => {
        const run = runs.find((r) => r.id === id)!;
        if (run.status !== "completed") {
          run.status = "completed";
          running -= 1;
        }
        return { ...run };
      },
      listJobs: async () => [],
    } as unknown as GitHubPort;
    return { gh, dispatched, peak: () => peak, runs };
  }
  const make = (gh: GitHubPort, maxJobs: number, store = new Map<string, string>()) =>
    new Timekeeper(gh, { maxJobs, intents: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) }, pollMs: 0, sleep: async () => {} });

  it("never has more than MAX_JOBS jobs running or waiting", async () => {
    const f = fakeGitHub();
    const tk = make(f.gh, 4);
    const requests = Array.from({ length: 6 }, (_, i) => ({ ref: "m", only: "x", label: `l${i}`, jobs: 2 }));
    const results = await tk.runMany(requests);
    expect(results).toHaveLength(6);
    expect(f.peak()).toBeLessThanOrEqual(2); // two runs of two jobs
  });
  it("runs a whole-pipeline run alone", async () => {
    const f = fakeGitHub();
    const tk = make(f.gh, 4);
    await Promise.all([tk.runExclusive({ ref: "m", only: "all", label: "p", jobs: 32 }), tk.runMany([{ ref: "m", only: "x", label: "q", jobs: 1 }])]);
    expect(f.peak()).toBe(1);
  });
  it("reuses a run that has the label and dispatches nothing", async () => {
    const f = fakeGitHub();
    f.runs.push({ id: 99, label: "l", ref: "m", url: "u", status: "completed", conclusion: "success" });
    const [result] = await make(f.gh, 4).runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(result!.run.id).toBe(99);
    expect(f.dispatched).toEqual([]);
  });
  it("retries a cancelled run once and then reports no result", async () => {
    const f = fakeGitHub({ cancelFirst: true });
    const [result] = await make(f.gh, 4).runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(f.dispatched).toEqual(["l", "l/retry-1"]);
    expect(result!.noResult).toBe(false);
    const g = fakeGitHub({ cancelFirst: true });
    g.runs.length = 0;
    const always = { ...g.gh, dispatch: async (r: { label: string; ref: string }) => g.runs.push({ id: g.runs.length + 1, label: r.label, ref: r.ref, url: "u", status: "queued", conclusion: "cancelled" }) } as unknown as GitHubPort;
    const [bad] = await make(always, 4).runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(bad!.noResult).toBe(true);
  });
  it("does not dispatch a second time while a dispatched run may still be on its way", async () => {
    const f = fakeGitHub();
    const store = new Map([["dispatch:l", String(Date.now())]]);
    let calls = 0;
    const gh = { ...f.gh, findRunByLabel: async (label: string) => (++calls < 3 ? null : { id: 5, label, ref: "m", url: "u", status: "completed", conclusion: "success" }) } as unknown as GitHubPort;
    await make(gh, 4, store).runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(f.dispatched).toEqual([]);
  });
  it("dispatches again when a dispatched run never shows up, even in a fresh list", async () => {
    const f = fakeGitHub();
    const store = new Map([["dispatch:l", "0"]]);
    let calls = 0;
    const fresh: boolean[] = [];
    const gh = {
      ...f.gh,
      findRunByLabel: async (label: string, options?: { fresh?: boolean }) => {
        fresh.push(options?.fresh === true);
        return ++calls < 4 ? null : { id: 5, label, ref: "m", url: "u", status: "completed", conclusion: "success" };
      },
    } as unknown as GitHubPort;
    await make(gh, 4, store).runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(f.dispatched).toEqual(["l"]);
    expect(fresh).toEqual([false, false, true, false]); // the fresh look comes right before the second dispatch
  });
  it("does not dispatch again when the fresh list has the run the cached one did not", async () => {
    const f = fakeGitHub();
    const store = new Map([["dispatch:l", "0"]]);
    const gh = {
      ...f.gh,
      findRunByLabel: async (label: string, options?: { fresh?: boolean }) => (options?.fresh ? { id: 5, label, ref: "m", url: "u", status: "completed", conclusion: "success" } : null),
    } as unknown as GitHubPort;
    const [result] = await make(gh, 4, store).runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(f.dispatched).toEqual([]);
    expect(result!.run.id).toBe(5);
  });
  it("waits 6 minutes by default before it decides a dispatch never showed up", async () => {
    const f = fakeGitHub();
    let clock = 0;
    const store = new Map([["dispatch:l", "0"]]);
    const gh = { ...f.gh, findRunByLabel: async (label: string) => (f.dispatched.length === 0 ? null : { id: 5, label, ref: "m", url: "u", status: "completed", conclusion: "success" }) } as unknown as GitHubPort;
    const tk = new Timekeeper(gh, { maxJobs: 4, intents: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) }, pollMs: 0, now: () => clock, sleep: async () => void (clock += 2 * 60_000) });
    await tk.runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    // The polls are 2 minutes apart: at 2, 4 and 6 minutes the 6-minute wait is not over (it must be passed); at 8 it is.
    expect(f.dispatched).toEqual(["l"]);
    expect(store.get("dispatch:l")).toBe(String(8 * 60_000));
  });
});

describe("Timekeeper: a run that is slow to show up", () => {
  it("dispatches once more, not once per poll, while the run is still not in the list", async () => {
    const dispatched: string[] = [];
    let calls = 0;
    let clock = 0;
    const gh = {
      findRunByLabel: async (label: string) => (++calls < 8 ? null : { id: 5, label, ref: "m", url: "u", status: "completed", conclusion: "success" }),
      dispatch: async ({ label }: { label: string }) => void dispatched.push(label),
      listJobs: async () => [],
    } as unknown as GitHubPort;
    const store = new Map([["dispatch:l", "0"]]);
    const tk = new Timekeeper(gh, {
      maxJobs: 4,
      intents: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) },
      pollMs: 0,
      visibleWithinMs: 100,
      sleep: async () => void (clock += 10),
      now: () => clock + 1000,
    });
    await tk.runMany([{ ref: "m", only: "x", label: "l", jobs: 1 }]);
    expect(dispatched).toEqual(["l"]);
  });
});

describe("agents", () => {
  const answer = JSON.stringify(PICK);
  it("lets the Analyst use the calculator, then recomputes the estimate itself", async () => {
    const model = scriptedModel({
      id: "analyst",
      turns: [
        { toolCalls: [{ id: "1", name: "calculator", arguments: { match: "oracle", split: 2 } }] },
        answer.replace("Split oracle into two parts", "Split oracle (model says 1s)"),
      ],
    });
    const analyst = new Analyst({ id: model.id, providers: [model] });
    const pitch = await analyst.pick({ jobs: jobTable(), backlog: ["Split oracle into two parts"], history: [] });
    expect(pitch?.estimateMs).toBeLessThan(pitch!.baselineMs);
    const toolMessage = model.requests[1]!.messages.find((m) => m.role === "tool");
    expect(String(toolMessage?.content)).toContain('"estimateMs"');
  });
  it("asks again when the calculator says the idea does not help, then gives up", async () => {
    const useless = JSON.stringify({ ...PICK, modification: { match: "oracle", scale: 1 } });
    const model = scriptedModel({ id: "analyst", turns: [useless, "not json at all"] });
    const analyst = new Analyst({ id: model.id, providers: [model] });
    expect(await analyst.pick({ jobs: jobTable(), backlog: [], history: [] })).toBeNull();
    const lastPrompt = JSON.stringify(model.requests[1]!.messages);
    expect(lastPrompt).toContain("does not make the stage faster");
  });
  it("refuses a split into three while the limit is 20 machines", () => {
    expect(() => validatePick({ ...PICK, modification: { match: "o", split: 3 } } as never)).toThrow(/three/);
    expect(() => validatePick({ ...PICK, kind: "x" } as never)).toThrow(/kind/);
    expect(() => validatePick({ ...PICK, db: "Oracle; rm" } as never)).toThrow(/db/);
    // The model cannot choose the jobs; plain code derives them from the database.
    expect(validatePick({ ...PICK, modification: { match: ".*", split: 2 } } as never).modification.match).toBe(" / oracle( \\(\\d+\\))?$");
  });
  it("lets the Inspector describe a bug and keeps its suspicions", async () => {
    const model = scriptedModel({ id: "inspector", turns: [JSON.stringify({ file: "a.ts", description: "d", instruction: "i" })] });
    const bug = await new InspectorAgent({ id: model.id, providers: [model] }).describeBug({ diff: "x", driverDir: "d", only: "o" });
    expect(bug).toMatchObject({ file: "a.ts", suspicions: [] });
    const empty = scriptedModel({ id: "inspector", turns: ["{}"] });
    await expect(new InspectorAgent({ id: empty.id, providers: [empty] }).describeBug({ diff: "", driverDir: "", only: "" })).rejects.toThrow();
  });
  it("reads the model from OMEGA_MODEL", () => {
    expect(modelFromEnv({ OMEGA_MODEL: "anthropic:x" } as never).id).toBe("anthropic:x");
    expect(() => modelFromEnv({} as never)).toThrow(/OMEGA_MODEL/);
    expect(() => extractJson("no braces")).toThrow();
  });
});

describe("records", () => {
  it("adds costs once per key and stops at the budget", () => {
    const dir = new RunDir(join(tmp(), "runs"));
    const ledger = new CostLedger(dir, 1);
    ledger.record("a", 0.4, "omega");
    ledger.record("a", 0.4, "omega"); // the same step run again after a restart
    ledger.record("b", 0.3, "tirion");
    expect(ledger.totalUsd()).toBeCloseTo(0.7);
    expect(ledger.totalUsd("tirion")).toBeCloseTo(0.3);
    expect(ledger.overBudget()).toBe(false);
    ledger.record("c", 0.3, "tirion");
    expect(ledger.overBudget()).toBe(true);
  });
  it("writes one line per event, for machines and for people", () => {
    const dir = new RunDir(join(tmp(), "runs"));
    new EventLog(dir, () => new Date("2026-12-17T01:00:00Z")).event("exp-001", "time", "round 1 passed", "https://x/runs/1");
    expect(readJsonLines(join(dir.root, "log.jsonl"))).toEqual([
      { ts: "2026-12-17T01:00:00.000Z", experiment: "exp-001", step: "time", result: "round 1 passed", link: "https://x/runs/1" },
    ]);
  });
  it("formats durations and medians", () => {
    expect(formatDuration(747_000)).toBe("12m27s");
    expect(median([3, 1, 2, 10])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
});
