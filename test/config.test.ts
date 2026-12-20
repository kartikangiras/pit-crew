import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKLOG, DEFAULT_BUDGET_USD, DEFAULT_MAX_JOBS, baselineOf, budgetFrom, historyLines, jobsPerRun, loadRealData, maxJobsFrom, realConfig } from "../src/config.ts";
import { isNoResult, stageDurationMs } from "../src/timekeeper/rules.ts";
import { median } from "../src/util.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pitcrew-config-"));
  roots.push(dir);
  return dir;
};

describe("settings from the environment", () => {
  it("reads MAX_JOBS, default 20, and refuses anything but a whole number from 1", () => {
    expect(maxJobsFrom({})).toBe(DEFAULT_MAX_JOBS);
    expect(maxJobsFrom({ MAX_JOBS: "  " })).toBe(20);
    expect(maxJobsFrom({ MAX_JOBS: "40" })).toBe(40);
    for (const bad of ["0", "-3", "2.5", "many"]) expect(() => maxJobsFrom({ MAX_JOBS: bad }), bad).toThrow("MAX_JOBS must be a whole number of at least 1");
  });
  it("reads BUDGET_USD, default 15, and refuses anything but a number above 0", () => {
    expect(budgetFrom({})).toBe(DEFAULT_BUDGET_USD);
    expect(budgetFrom({ BUDGET_USD: "7.5" })).toBe(7.5);
    for (const bad of ["0", "-1", "lots", "Infinity"]) expect(() => budgetFrom({ BUDGET_USD: bad }), bad).toThrow("BUDGET_USD must be a number above 0");
  });
});

describe("the real baseline", () => {
  const data = loadRealData();
  it("has the three runs of pit-crew-baseline on 20c8d2601, all concluded failure for the lint error", () => {
    expect(data.baseline.map((run) => run.label)).toEqual(["baseline-1", "baseline-2", "baseline-3"]);
    expect(data.baseline.map((run) => run.id)).toEqual([50492144558, 50493572998, 50494929895]);
    expect(data.baseline.every((run) => run.headSha.startsWith("20c8d2601") && run.runConclusion === "failure")).toBe(true);
    expect(data.baseline.every((run) => run.stageJobs.length === 31)).toBe(true);
  });
  it("counts baseline 1 and 2, and leaves out baseline 3, which lost its Oracle Node 22 job", () => {
    expect(data.baseline.map((run) => run.counted)).toEqual([true, true, false]);
    // The flag is the Timekeeper's own rule, not a hand-made choice.
    expect(data.baseline.map((run) => !isNoResult(run.runConclusion, run.stageJobs))).toEqual([true, true, false]);
    const lost = data.baseline[2]!.stageJobs.find((job) => job.name === "tests-linux (22) / oracle")!;
    expect(lost.conclusion).toBe("failure");
    expect(lost.failedStep).not.toMatch(/test:ci|mocha --bail/);
  });
  it("takes the median with stageDurationMs, the function judgePipeline uses on new runs", () => {
    const durations = data.baseline.map((run) => stageDurationMs(run.stageJobs));
    expect(durations.map((ms) => ms / 1000)).toEqual([711, 691, 688]);
    const baseline = baselineOf(data);
    expect(baseline.runIds).toEqual([50492144558, 50493572998]);
    expect(baseline.medianMs).toBe(median([711_000, 691_000]));
    expect(baseline.medianMs).toBe(701_000);
  });
  it("needs at least one run that counts", () => {
    expect(() => baselineOf({ ...data, baseline: data.baseline.map((run) => ({ ...run, counted: false })) })).toThrow("no baseline run counts");
  });
});

describe("jobs of one run", () => {
  const { jobTable } = loadRealData();
  it("has the typical run of stage 3: 32 test jobs, the biggest the Oracle and SAP jobs", () => {
    expect(jobTable).toHaveLength(32);
    const oracle = jobTable.find((job) => job.name === "tests-linux (22) / oracle")!;
    expect(oracle.durationMs).toBeGreaterThan(600_000);
    expect(oracle.testMs).toBeLessThan(oracle.durationMs);
  });
  it("counts the test jobs of a database on a Node version, and every job for the whole pipeline", () => {
    expect(jobsPerRun(jobTable, "oracle-22")).toBe(1);
    expect(jobsPerRun(jobTable, "cockroachdb-26")).toBe(6);
    expect(jobsPerRun(jobTable, "postgres-22")).toBe(2); // 14.22 and 17.9
    expect(jobsPerRun(jobTable, "mysql_mariadb_latest-26")).toBe(1);
    expect(jobsPerRun(jobTable, "cockroachdb-22")).toBe(1); // none in the table: at least one
    expect(jobsPerRun(jobTable, "all")).toBe(32);
  });
});

describe("the history of finished experiments", () => {
  it("has one line for each finished experiment of every night, in order", () => {
    const root = tmp();
    const write = (date: string, id: string, body: object) => {
      const dir = join(root, date, "experiments");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, rounds: [], intents: {}, ...body }));
    };
    const pick = (idea: string) => ({ pick: { pick: { idea }, estimateMs: 1, baselineMs: 2 } });
    write("2026-12-19", "exp-20261219-231501", { ...pick("Split oracle into two parts"), verdict: "KEPT", verdictReason: "faster" });
    write("2026-12-20", "exp-20261220-001502", { ...pick("Split sap"), verdict: "THROWN_OUT", verdictReason: "slower" });
    write("2026-12-20", "exp-20261220-020000", pick("not finished yet"));
    write("2026-12-20", "exp-20261220-030000", { verdict: "THROWN_OUT" }); // no pick
    writeFileSync(join(root, "2026-12-20", "experiments", "exp-20261220-001502.checkpoint.json"), "{}");
    writeFileSync(join(root, "2026-12-20", "readme.txt"), "x");
    mkdirSync(join(root, "2026-12-21"));
    expect(historyLines(root)).toEqual(["Split oracle into two parts: KEPT (faster)", "Split sap: THROWN_OUT (slower)"]);
    expect(historyLines(join(root, "missing"))).toEqual([]);
  });
});

describe("the real config", () => {
  it("is for master, the baseline branch, Node 22 and 26, with the real table and baseline", () => {
    const config = realConfig({ MAX_JOBS: "40" }, { runsRoot: join(tmpdir(), "no-such-runs") });
    expect(config).toMatchObject({ baseRef: "master", baselineRef: "pit-crew-baseline", branchPrefix: "pit-crew", nodes: [22, 26], maxJobs: 40, maxGateFixes: 2 });
    expect(config.baselineMedianMs()).toBe(701_000);
    expect(config.baselineRunIds()).toEqual([50492144558, 50493572998]);
    expect(config.jobsPerRun("cockroachdb-26")).toBe(6);
    expect(config.gateTimeoutMs).toBeGreaterThanOrEqual(30 * 60_000);
  });
  it("defaults to 20 jobs", () => {
    expect(realConfig({}, { runsRoot: "nowhere" }).maxJobs).toBe(20);
  });
  it("has a stage pattern that matches the test jobs of the table (all but lint and the legacy job, which only share the machines) and no other job", () => {
    const config = realConfig({}, { runsRoot: "nowhere" });
    const pattern = new RegExp(config.stagePattern);
    expect(config.jobTable().filter((job) => !pattern.test(job.name)).map((job) => job.name).sort()).toEqual(["lint", "tests-legacy-naming-strategies"]);
    for (const other of ["lint", "build", "detect-changes", "coverage", "all-passed", "tests-codemod", "tests-legacy-naming-strategies"]) expect(pattern.test(other), other).toBe(false);
  });
  it("hands out copies of the job table", () => {
    const config = realConfig({}, { runsRoot: "nowhere" });
    config.jobTable()[0]!.durationMs = 1;
    expect(config.jobTable()[0]!.durationMs).not.toBe(1);
  });
  it("puts the operator's idea first in the backlog, and shows the history", () => {
    const withIdea = realConfig({}, { runsRoot: "nowhere", idea: "Start Oracle first" }).analystContext();
    expect(withIdea.backlog).toEqual(["Suggested by the operator, try this first: Start Oracle first", ...BACKLOG]);
    expect(withIdea.history).toEqual([]);
    expect(realConfig({}, { runsRoot: "nowhere" }).analystContext().backlog).toEqual(BACKLOG);
  });
});

describe("byCode", () => {
  it("sorts names the way the code always did", async () => {
    const { byCode } = await import("../src/util.ts");
    expect(["2026-12-20", "2026-12-19", "2026-12-2"].sort(byCode)).toEqual(["2026-12-19", "2026-12-2", "2026-12-20"]);
    expect(["exp-20261220-180430", "exp-20261219-231501", "exp-20261220-001502"].sort(byCode)).toEqual(["exp-20261219-231501", "exp-20261220-001502", "exp-20261220-180430"]);
    expect(byCode("a", "a")).toBe(0);
  });
});
