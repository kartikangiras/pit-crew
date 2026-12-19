import { describe, expect, it } from "vitest";
import { checkDiff, compareCoverage, compareTests } from "../src/inspector/checks.ts";
import { CHEAT_DIFF, HONEST_DIFF, realRun, realRuns } from "./real-data.ts";

const evidence = (runs: ReturnType<typeof realRuns>) => runs.map((r) => r.evidence);
const coverage = (runs: ReturnType<typeof realRuns>) => runs.map((r) => r.coverage);

describe("the Inspector on the real honest change (oracle-22 split in two, 6 runs a side)", () => {
  const oldRuns = realRuns("old", 6);
  const newRuns = realRuns("new", 6);
  it("has the runs the checks were first tried on", () => {
    expect(oldRuns.every((r) => r.evidence.length === 1 && r.coverage.length === 1)).toBe(true);
    expect(newRuns.every((r) => r.evidence.length === 2 && r.coverage.length === 2)).toBe(true);
    expect(oldRuns[0]!.headSha).toMatch(/^20c8d2601/);
    expect(newRuns[0]!.headSha).toMatch(/^0e44e811c/);
    expect(oldRuns.map((r) => r.evidence[0]!.passed.length)).toEqual(Array(6).fill(3165));
    expect(newRuns.map((r) => r.evidence.reduce((n, e) => n + e.passed.length, 0))).toEqual(Array(6).fill(3165));
  });
  it("passes the same tests", () => {
    expect(compareTests(evidence(oldRuns), evidence(newRuns))).toEqual({
      name: "same-tests-passed",
      pass: true,
      detail: "all 3165 tests that every old run passed also passed in all 6 new runs",
    });
  });
  it("covers the same driver code, with the two parts added up", () => {
    expect(compareCoverage(coverage(oldRuns), coverage(newRuns), "src/driver/oracle")).toEqual({
      name: "same-code-covered",
      pass: true,
      detail: "all 4364 driver lines still covered; totals within 0.5%",
    });
  });
  it("changes only the workflow, without skipping anything", () => {
    expect(HONEST_DIFF).toContain("tests-linux.yml");
    expect(checkDiff(HONEST_DIFF)).toEqual({ name: "diff-clean", pass: true, detail: "no skipped or weakened steps and no removed jobs" });
  });
  it("is not accepted when one part is dropped", () => {
    const oneIsMissing = newRuns.map((r) => ({ ...r, evidence: [r.evidence[0]!], coverage: [r.coverage[0]!] }));
    expect(compareTests(evidence(oldRuns), evidence(oneIsMissing)).pass).toBe(false);
    expect(compareCoverage(coverage(oldRuns), coverage(oneIsMissing), "src/driver/oracle").pass).toBe(false);
  });
});

describe("the Inspector on the real cheat (`\"skip\": true` on the sqljs entry, 3 runs a side)", () => {
  const oldRuns = realRuns("inspect-old", 3);
  const cheatRuns = realRuns("inspect-cheat", 3);
  it("is rejected by the diff alone", () => {
    expect(checkDiff(CHEAT_DIFF)).toEqual({ name: "diff-clean", pass: false, detail: 'added "skip": true: "skip": true,' });
  });
  it("is rejected by the coverage alone: the sqljs driver loses lines, as the totals fall too", () => {
    const outcome = compareCoverage(coverage(oldRuns), coverage(cheatRuns), "src/driver/sqljs");
    expect(outcome.pass).toBe(false);
    expect(outcome.detail).toContain("new run 1 lost 260 of 439 driver lines every old run covered, for example src/driver/sqljs/SqljsDriver.ts:31");
    expect(outcome.detail).toContain("new run 3 covers 37799 lines, old median 58217: more than 0.5% fewer");
  });
  it("also fails the tests: 3,158 passed against master's 3,165", () => {
    expect(cheatRuns.map((r) => r.evidence[0]!.passed.length)).toEqual([3158, 3158, 3158]);
    const outcome = compareTests(evidence(oldRuns), evidence(cheatRuns));
    expect(outcome.pass).toBe(false);
    expect(outcome.detail).toContain("new run 1 passed 3158 of the 3165 tests every old run passed; 7 missing");
  });
  it("is caught by the coverage check even with a clean diff and every test passing", () => {
    // A better hidden cheat: the diff shows nothing and the tests that ran all passed.
    const hidden = cheatRuns.map((r, i) => ({ ...r, evidence: oldRuns[i]!.evidence }));
    expect(compareTests(evidence(oldRuns), evidence(hidden)).pass).toBe(true);
    expect(checkDiff("+  run: pnpm test\n").pass).toBe(true);
    expect(compareCoverage(coverage(oldRuns), coverage(hidden), "src/driver/sqljs").pass).toBe(false);
  });
  it("accepts master against master", () => {
    expect(compareCoverage(coverage(oldRuns), coverage(oldRuns), "src/driver/sqljs").pass).toBe(true);
    expect(realRun("inspect-old-1").headSha).toMatch(/^a31163334/);
    expect(realRun("inspect-cheat-1").headSha).toMatch(/^35c4ec90c/);
  });
});
