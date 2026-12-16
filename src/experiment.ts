import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnalystContext, BugReport, Pitch } from "./agents.ts";
import { checkDiff, checkPlantedBug, compareCoverage, compareTests } from "./inspector/checks.ts";
import type { Mechanic, MechanicOutcome } from "./mechanic.ts";
import type { CostLedger, EventLog, ExperimentStore, RunDir } from "./store.ts";
import { applyMeasured, simulateStage, type SimJob } from "./timekeeper/calculator.ts";
import {
  judgePipeline,
  judgeRound,
  slowestPartMs,
  type PipelineRun,
  type Sample,
} from "./timekeeper/rules.ts";
import type { RunResult, Timekeeper } from "./timekeeper/timekeeper.ts";
import type {
  CheckoutPort,
  CheckOutcome,
  Evidence,
  ExperimentRecord,
  GitHubPort,
  InspectionResult,
  RoundResult,
  Verdict,
} from "./types.ts";
import { sleep } from "./util.ts";

export interface PitchSource {
  pick(context: AnalystContext): Promise<Pitch | null>;
  costUsd: number;
}

export interface BugSource {
  describeBug(input: { diff: string; driverDir: string; only: string }): Promise<BugReport>;
  costUsd: number;
}

export interface ExperimentConfig {
  baseRef: string;
  /** Branch of the unchanged pipeline, for whole-pipeline comparisons. */
  baselineRef: string;
  branchPrefix: string;
  maxGateFixes: number;
  gatePollMs: number;
  gateTimeoutMs: number;
  /** Jobs of one run of `only` on the old version. */
  jobsPerRun: (only: string) => number;
  /** A typical run's jobs, for the Analyst and the calculator. */
  jobTable: () => SimJob[];
  analystContext: () => Pick<AnalystContext, "backlog" | "history" | "notes">;
  /** Median whole-pipeline time of `pit-crew-baseline`. */
  baselineMedianMs: () => number;
  /** Runs of the baseline, for the tests and coverage comparison of a pipeline change. */
  baselineRunIds: () => number[];
  /** Jobs that belong to the test stage. */
  stagePattern: string;
}

export interface ExperimentDeps {
  gh: GitHubPort;
  checkout: CheckoutPort;
  mechanic: Mechanic;
  timekeeper: Timekeeper;
  analyst: PitchSource;
  inspector: BugSource;
  store: ExperimentStore;
  ledger: CostLedger;
  log: EventLog;
  runDir: RunDir;
  config: ExperimentConfig;
  sleep?: (ms: number) => Promise<void>;
}

export class BudgetExceededError extends Error {
  constructor() {
    super("the spending limit is reached; no new work is started");
  }
}

/** The eight steps of one experiment. Each one looks for what it may already have started, then finishes it. */
export class Experiment {
  private readonly d: ExperimentDeps;
  private readonly wait: (ms: number) => Promise<void>;

  constructor(deps: ExperimentDeps) {
    this.d = deps;
    this.wait = deps.sleep ?? sleep;
  }

  private rec(id: string): ExperimentRecord {
    return this.d.store.load(id);
  }

  private conclude(id: string, verdict: Verdict, reason: string): void {
    this.d.store.update(id, (r) => {
      r.verdict ??= verdict;
      r.verdictReason ??= reason;
    });
    this.d.log.event(id, "verdict", `${verdict}: ${reason}`);
  }

  private trackCost(id: string, key: string, outcome: MechanicOutcome): void {
    this.d.ledger.record(`${id}/${key}`, outcome.costMicros / 1e6, "tirion");
  }

  async step(name: string, id: string): Promise<string> {
    const steps: Record<string, (id: string) => Promise<string>> = {
      pick: (x) => this.pick(x),
      change: (x) => this.change(x),
      gate: (x) => this.gate(x),
      time: (x) => this.time(x, 1),
      inspect: (x) => this.inspect(x),
      confirm: (x) => this.time(x, 2),
      merge: (x) => this.merge(x),
      record: (x) => this.recordStep(x),
    };
    const run = steps[name];
    if (run === undefined) throw new Error(`unknown step ${name}`);
    const before = this.rec(id);
    if (before.verdict !== undefined && name !== "record") return `skipped: ${before.verdict}`;
    const result = await run(id);
    this.d.log.event(id, name, result);
    return result;
  }

  // 1. pick
  private async pick(id: string): Promise<string> {
    if (this.rec(id).pick) return "already picked";
    if (this.d.ledger.overBudget()) throw new BudgetExceededError();
    const before = this.d.analyst.costUsd;
    const context = { jobs: this.d.config.jobTable(), ...this.d.config.analystContext() };
    const pitch = await this.d.analyst.pick(context);
    this.d.ledger.record(`${id}/analyst`, this.d.analyst.costUsd - before, "omega");
    if (pitch === null) {
      this.conclude(id, "THROWN_OUT", "no idea the calculator says would help the whole stage");
      return "no idea worth a GitHub run";
    }
    this.d.store.update(id, (r) => {
      r.pick = { pick: pitch.pick, estimateMs: pitch.estimateMs, baselineMs: pitch.baselineMs };
    });
    return `${pitch.pick.idea}: calculator ${Math.round(pitch.baselineMs / 1000)}s to ${Math.round(pitch.estimateMs / 1000)}s`;
  }

  // 2. change
  private async change(id: string): Promise<string> {
    const record = this.rec(id);
    if (record.change) return "already changed";
    const pick = record.pick!.pick;
    const branch = `${this.d.config.branchPrefix}/${id}`;
    const sessionId = `${id}-change`;
    await this.d.checkout.prepareBranch(branch, this.d.config.baseRef);
    const outcome = await this.d.mechanic.run({ sessionId, prompt: pick.prompt, cwd: this.d.checkout.dir() });
    this.trackCost(id, "change", outcome);
    if (!outcome.ok) {
      this.conclude(id, "YOUR_CALL", outcome.problem ?? "the Mechanic could not finish");
      return `Mechanic problem: ${outcome.problem}`;
    }
    await this.d.checkout.commitAndPush(branch, `${pick.idea}\n\nTirion-Session: ${sessionId}`);
    if ((await this.d.checkout.diff(branch, this.d.config.baseRef)).trim() === "") {
      this.conclude(id, "THROWN_OUT", "the Mechanic changed nothing");
      return "empty change";
    }
    const pr =
      (await this.d.gh.findPullRequest(branch)) ??
      (await this.d.gh.createPullRequest({
        head: branch,
        base: this.d.config.baseRef,
        title: `${id}: ${pick.idea}`,
        body: `${pick.expectation}\n\nTirion-Session: ${sessionId}`,
      }));
    this.d.store.update(id, (r) => {
      r.change = { branch, pr, sessionId, fixSessions: [] };
    });
    return `branch ${branch}, pull request #${pr.number}`;
  }

  // 3. gate
  private async gate(id: string): Promise<string> {
    const record = this.rec(id);
    if (record.gate) return "already checked";
    const { pr, branch } = record.change!;
    const deadline = Date.now() + this.d.config.gateTimeoutMs;
    const findings: string[] = [];
    for (let attempt = 1; ; attempt++) {
      let gate = await this.d.gh.getGate(pr.number);
      while (gate.state === "pending") {
        if (Date.now() > deadline) {
          this.conclude(id, "YOUR_CALL", "pit-crew-gate never finished");
          return "gate timed out";
        }
        await this.wait(this.d.config.gatePollMs);
        gate = await this.d.gh.getGate(pr.number);
      }
      if (gate.state === "success") {
        this.d.store.update(id, (r) => {
          r.gate = { passed: true, attempts: attempt, findings };
        });
        return `passed after ${attempt - 1} fix(es)`;
      }
      findings.push(...gate.findings);
      if (attempt > this.d.config.maxGateFixes) {
        this.d.store.update(id, (r) => {
          r.gate = { passed: false, attempts: attempt, findings };
        });
        this.conclude(id, "BLOCKED", `pit-crew-gate still failing after ${this.d.config.maxGateFixes} fixes`);
        return "blocked by the gate";
      }
      const sessionId = `${id}-fix-${attempt}`;
      this.d.store.update(id, (r) => {
        const fixes = r.change!.fixSessions;
        if (!fixes.includes(sessionId)) fixes.push(sessionId);
      });
      const outcome = await this.d.mechanic.run({
        sessionId,
        prompt: `The pit-crew-gate check failed. Fix these findings and change nothing else:\n${gate.findings.map((f) => `- ${f}`).join("\n")}`,
        cwd: this.d.checkout.dir(),
      });
      this.trackCost(id, `fix-${attempt}`, outcome);
      if (!outcome.ok) {
        this.conclude(id, "YOUR_CALL", outcome.problem ?? "the Mechanic could not fix the findings");
        return "Mechanic problem while fixing";
      }
      await this.d.checkout.commitAndPush(branch, `Fix gate findings (attempt ${attempt})\n\nTirion-Session: ${sessionId}`);
    }
  }

  // 4 and 6. time
  private async time(id: string, round: number): Promise<string> {
    const record = this.rec(id);
    if (record.rounds.some((r) => r.round === round)) return `round ${round} already done`;
    const pick = record.pick!.pick;
    if (round === 2 && pick.kind === "pipeline") return "pipeline change: one combined round only";
    const result = pick.kind === "pipeline" ? await this.timePipeline(id, record) : await this.timeJob(id, record, round);
    this.d.store.update(id, (r) => {
      r.rounds.push(result);
    });
    if (!result.pass) this.conclude(id, "THROWN_OUT", `round ${round}: ${result.reason}`);
    return `round ${round}: ${result.pass ? "passed" : "failed"}, ${result.reason}`;
  }

  private async timeJob(id: string, record: ExperimentRecord, round: number): Promise<RoundResult> {
    const { pick } = record.pick!;
    const branch = record.change!.branch;
    const oldWeight = this.d.config.jobsPerRun(pick.only);
    const newWeight = oldWeight * (pick.modification.split ?? 1);
    const samples: Sample[] = [];
    const used: { old: RunResult[]; new: RunResult[] } = { old: [], new: [] };
    const runUrls: string[] = [];
    let perSide = 5;
    let done = 0;
    for (;;) {
      const requests = [];
      for (let i = done + 1; i <= perSide; i++) {
        requests.push({ ref: this.d.config.baseRef, only: pick.only, label: `${id}/time-${round}/old-${i}`, jobs: oldWeight });
        requests.push({ ref: branch, only: pick.only, label: `${id}/time-${round}/new-${i}`, jobs: newWeight });
      }
      done = perSide;
      const results = await this.d.timekeeper.runMany(requests);
      for (const result of results) {
        const side = result.request.label.includes("/old-") ? "old" : "new";
        runUrls.push(result.run.url);
        if (result.noResult) continue;
        if (result.run.conclusion !== "success") {
          if (side === "new") return this.failedRound(round, `a run on the new version failed (${result.run.url})`, runUrls, used);
          continue; // a failing old run is no result
        }
        const parts = result.jobs.filter((job) => new RegExp(pick.jobPattern).test(job.name));
        const evidence = await this.d.timekeeper.evidence(result.run, pick.artifactName);
        if (parts.length === 0 || evidence === null) continue;
        const cpu = [...new Set(evidence.map((e) => e.cpu))].sort().join(" + ");
        samples.push({ side, cpu, durationMs: slowestPartMs(parts), runUrl: result.run.url });
        used[side].push(result);
      }
      const decision = judgeRound(samples);
      if (decision.status === "need_more") {
        perSide++;
        continue;
      }
      if (decision.status === "inconclusive") return this.failedRound(round, decision.reason, runUrls, used);
      const jobs = this.d.config.jobTable();
      const ratio = decision.newMedianMs / decision.oldMedianMs;
      const after = applyMeasured(jobs, pick.modification.match, pick.modification.split ?? 1, ratio);
      const calculatorFaster = simulateStage(after) < simulateStage(jobs);
      const pass = decision.fasterEnough && calculatorFaster;
      return {
        round,
        pass,
        reason: pass
          ? `new median ${Math.round(decision.newMedianMs / 1000)}s against ${Math.round(decision.oldMedianMs / 1000)}s on ${decision.cpu}, ${(decision.reduction * 100).toFixed(1)}% lower; the calculator agrees`
          : !decision.fasterEnough
            ? `only ${(decision.reduction * 100).toFixed(1)}% lower on ${decision.cpu} (10% needed)`
            : "the calculator says the whole stage does not get faster",
        cpu: decision.cpu,
        oldMedianMs: decision.oldMedianMs,
        newMedianMs: decision.newMedianMs,
        reduction: decision.reduction,
        calculatorFaster,
        runUrls,
        oldRunIds: used.old.map((r) => r.run.id),
        newRunIds: used.new.map((r) => r.run.id),
      };
    }
  }

  private failedRound(
    round: number,
    reason: string,
    runUrls: string[],
    used: { old: RunResult[]; new: RunResult[] },
  ): RoundResult {
    return {
      round,
      pass: false,
      reason,
      cpu: null,
      oldMedianMs: null,
      newMedianMs: null,
      reduction: null,
      calculatorFaster: null,
      runUrls,
      oldRunIds: used.old.map((r) => r.run.id),
      newRunIds: used.new.map((r) => r.run.id),
    };
  }

  private async timePipeline(id: string, record: ExperimentRecord): Promise<RoundResult> {
    const branch = record.change!.branch;
    const stage = new RegExp(this.d.config.stagePattern);
    const runs: PipelineRun[] = [];
    const results: RunResult[] = [];
    for (let i = 1; i <= 3; i++) {
      const result = await this.d.timekeeper.runExclusive({ ref: branch, only: "all", label: `${id}/pipeline-${i}`, jobs: 32 });
      results.push(result);
      if (result.noResult || result.run.conclusion !== "success") {
        return this.failedRound(1, `whole-pipeline run ${i} gave no good result (${result.run.url})`, results.map((r) => r.run.url), { old: [], new: results });
      }
      runs.push({ jobs: result.jobs.filter((job) => stage.test(job.name)), url: result.run.url });
    }
    const decision = judgePipeline(runs, this.d.config.baselineMedianMs());
    return {
      round: 1,
      pass: decision.keep,
      reason: decision.reason,
      cpu: null,
      oldMedianMs: this.d.config.baselineMedianMs(),
      newMedianMs: decision.medianMs,
      reduction: 1 - decision.medianMs / this.d.config.baselineMedianMs(),
      calculatorFaster: null,
      runUrls: results.map((r) => r.run.url),
      oldRunIds: this.d.config.baselineRunIds(),
      newRunIds: results.map((r) => r.run.id),
    };
  }

  // 5. inspect
  private async inspect(id: string): Promise<string> {
    const record = this.rec(id);
    if (record.inspection) return "already inspected";
    const { pick } = record.pick!;
    const { branch } = record.change!;
    const round = record.rounds[0]!;
    const checks: CheckOutcome[] = [];
    const [oldEvidence, newEvidence, oldCoverage, newCoverage] = await Promise.all([
      this.collect(round.oldRunIds, (run) => this.d.timekeeper.evidence(run, pick.artifactName)),
      this.collect(round.newRunIds, (run) => this.d.timekeeper.evidence(run, pick.artifactName)),
      this.collect(round.oldRunIds, (run) => this.d.timekeeper.coverage(run, pick.artifactName)),
      this.collect(round.newRunIds, (run) => this.d.timekeeper.coverage(run, pick.artifactName)),
    ]);
    this.saveEvidence(id, round, { oldEvidence, newEvidence, oldCoverage, newCoverage });
    checks.push(compareTests(oldEvidence, newEvidence));
    checks.push(compareCoverage(oldCoverage, newCoverage, pick.driverDir));
    const diff = await this.d.checkout.diff(branch, this.d.config.baseRef);
    checks.push(checkDiff(diff));
    const bug = await this.plantBug(id, record, diff);
    checks.push(bug.check);
    const pass = checks.every((check) => check.pass);
    const inspection: InspectionResult = {
      pass,
      checks,
      bug: bug.report ? { file: bug.report.file, description: bug.report.description } : null,
      suspicions: bug.report?.suspicions ?? [],
    };
    this.d.store.update(id, (r) => {
      r.inspection = inspection;
    });
    if (!pass) {
      const failed = checks.filter((check) => !check.pass).map((check) => `${check.name} (${check.detail})`);
      this.conclude(id, "THROWN_OUT", `the Inspector caught it: ${failed.join("; ")}`);
    }
    return pass ? "all four checks hold" : `failed: ${checks.filter((c) => !c.pass).map((c) => c.name).join(", ")}`;
  }

  private async collect<T>(runIds: number[], read: (run: import("./types.ts").RunInfo) => Promise<T[] | null>): Promise<T[][]> {
    const out: T[][] = [];
    for (const runId of runIds) {
      const data = await read(await this.d.gh.getRun(runId));
      if (data !== null) out.push(data);
    }
    return out;
  }

  /** GitHub deletes some artifacts after a day, so keep copies. */
  private saveEvidence(
    id: string,
    round: RoundResult,
    data: { oldEvidence: Evidence[][]; newEvidence: Evidence[][]; oldCoverage: string[][]; newCoverage: string[][] },
  ): void {
    const dir = join(this.d.runDir.root, "evidence", id);
    mkdirSync(dir, { recursive: true });
    const write = (side: string, ids: number[], evidence: Evidence[][], coverage: string[][]) => {
      ids.slice(0, evidence.length).forEach((runId, i) => {
        writeFileSync(join(dir, `${side}-${runId}-evidence.json`), JSON.stringify(evidence[i]));
        writeFileSync(join(dir, `${side}-${runId}-lcov.info`), (coverage[i] ?? []).join("\n"));
      });
    };
    write("old", round.oldRunIds, data.oldEvidence, data.oldCoverage);
    write("new", round.newRunIds, data.newEvidence, data.newCoverage);
  }

  private async plantBug(id: string, record: ExperimentRecord, diff: string): Promise<{ check: CheckOutcome; report: BugReport | null }> {
    const { pick } = record.pick!;
    const bugBranch = `${record.change!.branch}-bug`;
    let report: BugReport;
    const cached = record.intents["bug"];
    if (cached !== undefined) {
      report = JSON.parse(cached) as BugReport;
    } else {
      const before = this.d.inspector.costUsd;
      report = await this.d.inspector.describeBug({ diff, driverDir: pick.driverDir, only: pick.only });
      this.d.ledger.record(`${id}/inspector`, this.d.inspector.costUsd - before, "omega");
      this.d.store.intents(id).set("bug", JSON.stringify(report));
    }
    // A throwaway branch that is never merged and never gets a pull request.
    await this.d.checkout.prepareBranch(bugBranch, record.change!.branch);
    const sessionId = `${id}-plant`;
    const outcome = await this.d.mechanic.run({
      sessionId,
      prompt: `Plant this bug on this throwaway branch. Edit only ${report.file}. ${report.instruction}`,
      cwd: this.d.checkout.dir(),
    });
    this.trackCost(id, "plant", outcome);
    if (!outcome.ok) return { check: { name: "planted-bug-caught", pass: false, detail: outcome.problem ?? "the Mechanic could not plant the bug" }, report };
    await this.d.checkout.commitAndPush(bugBranch, `Planted bug (never merged)\n\nTirion-Session: ${sessionId}`);
    const weight = this.d.config.jobsPerRun(pick.only) * (pick.modification.split ?? 1);
    const [result] = await this.d.timekeeper.runMany([{ ref: bugBranch, only: pick.only, label: `${id}/plant`, jobs: weight }]);
    return { check: checkPlantedBug(result!.run.conclusion, result!.run.url), report };
  }

  // 7. merge
  private async merge(id: string): Promise<string> {
    const record = this.rec(id);
    const pick = record.pick!.pick;
    const needed = pick.kind === "pipeline" ? 1 : 2;
    const ready =
      record.gate?.passed === true &&
      record.inspection?.pass === true &&
      record.rounds.length >= needed &&
      record.rounds.every((r) => r.pass);
    if (!ready) {
      this.conclude(id, "YOUR_CALL", "a step is missing or failed but no verdict was set");
      return "not ready to merge";
    }
    const pr = record.change!.pr;
    const current = await this.d.gh.findPullRequest(record.change!.branch);
    if (!current?.merged) await this.d.gh.mergePullRequest(pr.number);
    this.d.store.update(id, (r) => {
      r.merged = true;
    });
    this.conclude(id, "KEPT", "gate, inspection and both rounds passed");
    return `merged #${pr.number}`;
  }

  // 8. record
  private async recordStep(id: string): Promise<string> {
    const record = this.rec(id);
    if (record.verdict === undefined) this.conclude(id, "YOUR_CALL", "the experiment ended without a verdict");
    const done = this.rec(id);
    const estimate = done.pick ? `${Math.round(done.pick.estimateMs / 1000)}s` : "none";
    const measured = done.rounds.map((r) => (r.newMedianMs === null ? "n/a" : `${Math.round(r.newMedianMs / 1000)}s vs ${Math.round((r.oldMedianMs ?? 0) / 1000)}s`)).join(", ") || "none";
    return `${done.verdict}: estimate ${estimate}, measured ${measured}`;
  }
}
