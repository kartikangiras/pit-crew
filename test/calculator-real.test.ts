import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyModification, simulateStage, type SimJob } from "../src/timekeeper/calculator.ts";
import { concurrentJobs, realStageMs, simJobsOfRun, testStageJobs, typicalJobTable, type RunJobs } from "../src/timekeeper/job-table.ts";
import { median } from "../src/util.ts";

const { runs } = JSON.parse(readFileSync(new URL("./data/typeorm-13-runs.json", import.meta.url), "utf8")) as { runs: RunJobs[] };
const minutes = (ms: number) => `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}s`;

describe("the job table from real TypeORM runs", () => {
  it("keeps the test stage and the jobs that share its machines, and fills in the three times", () => {
    expect(runs).toHaveLength(13);
    const run = runs.find((r) => r.id === 46986145669)!;
    const stage = testStageJobs(run.jobs);
    expect(stage.map((j) => j.name)).not.toContain("build");
    expect(stage.every((j) => /^tests-(linux \(\d+\)|windows) \//.test(j.name) && j.conclusion !== "skipped")).toBe(true);
    const sim = simJobsOfRun(run.jobs);
    expect(sim.map((j) => j.name).filter((n) => !stage.some((s) => s.name === n)).sort()).toEqual(["lint", "tests-legacy-naming-strategies"]);
    expect(sim).toHaveLength(stage.length + 2);
    for (const name of ["build", "docs", "format", "detect-changes", "tests-codemod", "coverage", "all-passed", "tests-linux (22) / cockroachdb"]) expect(sim.map((j) => j.name)).not.toContain(name);
    expect(sim.find((j) => j.name === "lint")!.testMs).toBeUndefined();
    expect(Math.min(...sim.map((j) => j.readyMs!))).toBe(0);
    const oracle = sim.find((j) => j.name === "tests-linux (22) / oracle")!;
    expect(oracle.durationMs).toBe(Date.parse("2026-12-02T22:46:13Z") - Date.parse("2026-12-02T22:34:38Z"));
    expect(oracle.testMs).toBeGreaterThan(0.8 * oracle.durationMs);
    expect(oracle.testMs).toBeLessThan(oracle.durationMs);
    expect(simJobsOfRun([])).toEqual([]);
    expect(concurrentJobs([])).toEqual([]);
    expect(realStageMs([])).toBe(0);
  });
  it("makes a typical table from the jobs most runs have", () => {
    const table = typicalJobTable(runs);
    const names = table.map((j) => j.name);
    expect(names).toContain("tests-linux (22) / oracle");
    expect(names).toContain("tests-linux (26) / cockroachdb (6)");
    expect(names).toContain("tests-windows / sqljs");
    expect(names.some((n) => n.startsWith("tests-linux (20)") || n.startsWith("tests-linux (24)"))).toBe(false);
    const oracle = table.find((j) => j.name === "tests-linux (22) / oracle")!;
    const seen = runs.flatMap((r) => simJobsOfRun(r.jobs).filter((j) => j.name === oracle.name));
    expect(oracle.durationMs).toBe(median(seen.map((j) => j.durationMs)));
    expect(oracle.testMs).toBeLessThan(oracle.durationMs);
  });
  it("says that Oracle in two parts makes the typical stage 2 to 8% faster (the Python model says about 5%)", () => {
    const oracleInTwo = (jobs: readonly SimJob[]) => jobs.flatMap((job) => (job.name.endsWith("/ oracle") ? applyModification([job], { match: "oracle", split: 2 }) : [job]));
    const gain = (jobs: readonly SimJob[]) => {
      const before = simulateStage(jobs);
      const after = simulateStage(oracleInTwo(jobs));
      return { before, after, faster: 1 - after / before };
    };
    const typical = gain(typicalJobTable(runs));
    // The same question asked of each real run on its own: the typical table smooths out slow runs, so check the spread too.
    const perRun = runs.map((run) => gain(simJobsOfRun(run.jobs)).faster);
    const perRunMedian = median(perRun);
    console.log(`Oracle in two on the typical table: ${minutes(typical.before)} -> ${minutes(typical.after)}, ${(typical.faster * 100).toFixed(1)}% faster; median of the 13 runs on their own: ${(perRunMedian * 100).toFixed(1)}%`);
    expect(typical.faster).toBeGreaterThanOrEqual(0.02);
    expect(typical.faster).toBeLessThanOrEqual(0.08);
    expect(perRunMedian).toBeGreaterThanOrEqual(0.02);
    expect(perRunMedian).toBeLessThanOrEqual(0.08);
  });
});

describe("the calculator against 13 real runs", () => {
  it("is within 5% typically and 15% at worst", () => {
    const rows = runs.map((run) => {
      const real = realStageMs(run.jobs);
      const calculator = simulateStage(simJobsOfRun(run.jobs), { machines: 20, trials: 3000 });
      return { run: run.id, real, calculator, error: (calculator - real) / real };
    });
    const abs = rows.map((r) => Math.abs(r.error));
    const typical = median(abs);
    const worst = Math.max(...abs);
    const table = rows.map((r) => `${r.run}  ${minutes(r.real).padStart(7)}  ${minutes(r.calculator).padStart(7)}  ${`${(r.error * 100).toFixed(1)}%`.padStart(7)}`);
    console.log(`run          real  calculator    error\n${table.join("\n")}\nmedian absolute error ${(typical * 100).toFixed(1)}%, worst ${(worst * 100).toFixed(1)}%`);
    expect(typical).toBeLessThanOrEqual(0.05);
    expect(worst).toBeLessThanOrEqual(0.15);
  });
});
