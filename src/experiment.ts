import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnalystContext, BugReport, Pitch, ReportSource } from "./agents.ts";
import { checkDiff, checkPlantedBug, diffProblems, compareCoverage, compareTests } from "./inspector/checks.ts";
import { WHOLE_PIPELINE, partOfJob, targetFor, versionOfJob, type Target } from "./targets.ts";
import { DELAY_NOTE, taskFor, type Mechanic, type MechanicOutcome } from "./mechanic.ts";
import type { CostLedger, EventLog, ExperimentStore, RunDir } from "./store.ts";
import { applyMeasured, simulateStage, type SimJob } from "./timekeeper/calculator.ts";
import { jobDurationMs, judgePipeline, judgeRound, runsPerSide, type PipelineRun, type Sample } from "./timekeeper/rules.ts";
import { MissingEvidenceError, type RunRequest, type RunResult, type Timekeeper } from "./timekeeper/timekeeper.ts";
import type {
  CheckoutPort,
  CheckOutcome,
  Evidence,
  ExperimentRecord,
  GateResult,
  GitHubPort,
  InspectionResult,
  RoundResult,
  RunInfo,
  Verdict,
} from "./types.ts";
import { isTransient } from "./transient.ts";
import { shortSummary, sleep } from "./util.ts";

export interface PitchSource {
  pick(context: AnalystContext): Promise<Pitch | null>;
  costUsd: number;
}

export interface BugSource {
  describeBug(input: { diff: string; driverDir: string; only: string; avoid?: string[] }): Promise<BugReport>;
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
  /** The most test jobs running or waiting at once. */
  maxJobs: number;
  /** Node versions for the timing rounds: round 1 on the first, round 2 on the second. */
  nodes: number[];
  /** Jobs of one run of `only` on the old version. */
  jobsPerRun: (only: string) => number;
  /** A typical run's jobs, for the Analyst and the calculator. */
  jobTable: () => SimJob[];
  analystContext: () => Pick<AnalystContext, "backlog" | "history" | "notes" | "tried">;
  /** Median whole-pipeline time of `pit-crew-baseline`. */
  baselineMedianMs: () => number;
  /** Runs of the baseline. Not the Inspector's old side for a pipeline change (their coverage artifacts expire after a day): that is a fresh run of the base ref. */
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
  /** Writes the morning report. Only the overnight loop uses it. */
  reporter?: ReportSource;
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
    const outcome = await this.d.mechanic.run({ sessionId, prompt: taskFor(pick), cwd: this.d.checkout.dir() });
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
    let warned = false; // the notice goes to the log once per pull request
    const warn = (notice?: string) => {
      if (notice && !warned) {
        warned = true;
        this.d.log.event(id, "gate-warning", notice, pr.url);
      }
    };
    for (let attempt = 1; ; attempt++) {
      // The diff check comes first, so that a rejected diff (such as a sleep inside a test job) never reaches CI: its problems
      // go to the Mechanic as findings, through the same fix loop and its limit.
      const rejected = await this.diffFindings(branch);
      let gate: GateResult = rejected.length > 0 ? { state: "failure", findings: rejected } : await this.d.gh.getGate(pr.number);
      warn(gate.notice);
      while (gate.state === "pending") {
        if (Date.now() > deadline) {
          this.conclude(id, "YOUR_CALL", "pit-crew-gate never finished");
          return "gate timed out";
        }
        await this.wait(this.d.config.gatePollMs);
        gate = await this.d.gh.getGate(pr.number);
        warn(gate.notice);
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
        prompt: `The pit-crew-gate check failed. Fix these findings and change nothing else:\n${gate.findings.map((f) => `- ${f}`).join("\n")}${this.delays(record) ? `\n\n${DELAY_NOTE}` : ""}`,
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

  /** The diff check's problems for the branch against the base, as gate findings. Plain code, no GitHub time. */
  private async diffFindings(branch: string): Promise<string[]> {
    return diffProblems(await this.d.checkout.diff(branch, this.d.config.baseRef)).map((problem) => `diff check: ${problem}`);
  }

  private delays(record: ExperimentRecord): boolean {
    return (record.pick?.pick.modification.readyAfterMs ?? 0) > 0;
  }

  private targetOf(record: ExperimentRecord, round: number): Target {
    const pick = record.pick!.pick;
    if (pick.kind === "pipeline") return WHOLE_PIPELINE;
    const nodes = this.d.config.nodes;
    return targetFor(pick.db, nodes[Math.min(round, nodes.length) - 1]!);
  }

  private nodeLabel(record: ExperimentRecord, round: number): string {
    return record.pick!.pick.kind === "pipeline" ? "" : ` (node ${this.d.config.nodes[Math.min(round, this.d.config.nodes.length) - 1]})`;
  }

  // 4 and 6. time: round 1 on the first Node version, round 2 on the second
  private async time(id: string, round: number): Promise<string> {
    const record = this.rec(id);
    if (record.rounds.some((r) => r.round === round)) return `round ${round} already done`;
    const pick = record.pick!.pick;
    if (round === 2 && pick.kind === "pipeline") return "pipeline change: one combined round only";
    let result: RoundResult;
    try {
      result = pick.kind === "pipeline" ? await this.timePipeline(id, record) : await this.timeJob(id, record, round);
    } catch (error) {
      if (error instanceof MissingEvidenceError) {
        this.conclude(id, "YOUR_CALL", error.message);
        return `evidence missing: ${error.message}`;
      }
      throw error;
    }
    this.d.store.update(id, (r) => {
      r.rounds.push(result);
    });
    if (!result.pass) {
      this.conclude(id, result.needsPerson ? "YOUR_CALL" : "THROWN_OUT", `round ${round}: ${result.reason}`);
      return `round ${round}: failed, ${result.reason}`;
    }
    if (round === 2) {
      // Round 2 is on the other Node version: the same tests and coverage must hold there too.
      let checks: CheckOutcome[];
      try {
        checks = await this.evidenceChecks(id, this.rec(id), 2);
      } catch (error) {
        if (!(error instanceof MissingEvidenceError)) throw error;
        this.conclude(id, "YOUR_CALL", error.message);
        return `evidence missing: ${error.message}`;
      }
      const inspection = this.d.store.update(id, (r) => {
        r.inspection!.checks.push(...checks);
        r.inspection!.pass = r.inspection!.checks.every((c) => c.pass);
      }).inspection!;
      if (!inspection.pass) this.concludeInspection(id, inspection.checks);
    }
    return `round ${round}: passed, ${result.reason}`;
  }

  private concludeInspection(id: string, checks: CheckOutcome[]): void {
    const failed = checks.filter((check) => !check.pass).map((check) => `${check.name} (${check.detail})`);
    this.conclude(id, "THROWN_OUT", `the Inspector caught it: ${failed.join("; ")}`);
  }

  private async timeJob(id: string, record: ExperimentRecord, round: number): Promise<RoundResult> {
    const { pick } = record.pick!;
    const target = this.targetOf(record, round);
    const branch = record.change!.branch;
    const jobRegex = new RegExp(target.jobRegex);
    const oldWeight = this.d.config.jobsPerRun(target.only);
    const newWeight = oldWeight * (pick.modification.split ?? 1);
    // One batch, started together. Never more runs afterwards.
    const perSide = runsPerSide(this.d.config.maxJobs, oldWeight, newWeight);
    const requests: RunRequest[] = [];
    for (let i = 1; i <= perSide; i++) {
      requests.push({ ref: this.d.config.baseRef, only: target.only, label: `${id}/time-${round}/old-${i}`, jobs: oldWeight });
      requests.push({ ref: branch, only: target.only, label: `${id}/time-${round}/new-${i}`, jobs: newWeight, retryOnTestFailure: true });
    }
    const results = await this.d.timekeeper.runMany(requests);
    const samples: Sample[] = [];
    const used: { old: RunResult[]; new: RunResult[] } = { old: [], new: [] };
    const runUrls = results.map((r) => r.run.url);
    for (const result of results) {
      const side = result.request.label.includes("/old-") ? "old" : "new";
      if (result.noResult) continue;
      if (result.testFailed) {
        if (side === "new") return this.failedRound(round, `the new version fails its tests (${result.run.url}), also on a second run`, runUrls, used);
        continue; // a failing old run is no result
      }
      if (result.run.conclusion !== "success") continue;
      const parts = result.jobs.filter((job) => jobRegex.test(job.name));
      const [first, ...others] = parts;
      // A successful run without the job we time is missing evidence, reported like a missing artifact, never skipped.
      if (!first) throw new MissingEvidenceError(`run ${result.run.url} succeeded but has no job matching ${target.jobRegex}`);
      const evidence = await this.d.timekeeper.evidence(result.run, target.evidenceRegex, parts.length);
      const slowest = others.reduce((a, b) => (jobDurationMs(b) > jobDurationMs(a) ? b : a), first);
      const forSlowest = evidence.find((e) => e.part === partOfJob(slowest.name) && e.version === versionOfJob(slowest.name));
      if (!forSlowest) throw new MissingEvidenceError(`run ${result.run.url} has no evidence for ${slowest.name}`);
      samples.push({ side, cpu: forSlowest.evidence.cpu, durationMs: jobDurationMs(slowest), runUrl: result.run.url });
      used[side].push(result);
    }
    const decision = judgeRound(samples);
    if (decision.status === "too_few") {
      return { ...this.failedRound(round, `${decision.reason}: not enough usable runs to decide`, runUrls, used), needsPerson: true };
    }
    const jobs = this.d.config.jobTable();
    const ratio = decision.newMedianMs / decision.oldMedianMs;
    const after = applyMeasured(jobs, pick.modification.match, pick.modification.split ?? 1, ratio);
    const calculatorFaster = simulateStage(after) < simulateStage(jobs);
    const pass = decision.fasterEnough && calculatorFaster;
    const basis = decision.cpu === null ? "all runs" : decision.cpu;
    return {
      round,
      pass,
      reason: pass
        ? `new median ${Math.round(decision.newMedianMs / 1000)}s against ${Math.round(decision.oldMedianMs / 1000)}s on ${basis}, ${(decision.reduction * 100).toFixed(1)}% lower; the calculator agrees`
        : !decision.fasterEnough
          ? `only ${(decision.reduction * 100).toFixed(1)}% lower on ${basis} (10% needed)`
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

  private failedRound(round: number, reason: string, runUrls: string[], used: { old: RunResult[]; new: RunResult[] }): RoundResult {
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
    // The Inspector's old side: one whole-pipeline run of the base ref, which has everything kept so far. The baseline runs
    // of 19 December are no use for it, because GitHub deletes coverage artifacts after a day. It runs exclusively, first,
    // and is retried once if it is no result, like every run. The timing judgement below still uses the baseline median.
    const old = await this.d.timekeeper.runExclusive({ ref: this.d.config.baseRef, only: "all", label: `${id}/pipeline-old`, jobs: 32 });
    if (old.noResult || old.run.conclusion !== "success") {
      // Not the change's fault, so a person decides.
      return {
        ...this.failedRound(1, `the whole-pipeline run of ${this.d.config.baseRef} that the Inspector compares with gave no good result (${old.run.url}${old.noResultReason ? `; ${old.noResultReason}` : ""})`, [old.run.url], { old: [old], new: [] }),
        needsPerson: true,
      };
    }
    for (let i = 1; i <= 3; i++) {
      const result = await this.d.timekeeper.runExclusive({ ref: branch, only: "all", label: `${id}/pipeline-${i}`, jobs: 32 });
      results.push(result);
      if (result.noResult || result.run.conclusion !== "success") {
        const why = result.noResultReason ? `; ${result.noResultReason}` : "";
        return this.failedRound(1, `whole-pipeline run ${i} gave no good result (${result.run.url}${why})`, [old.run.url, ...results.map((r) => r.run.url)], { old: [old], new: results });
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
      runUrls: [old.run.url, ...results.map((r) => r.run.url)],
      oldRunIds: [old.run.id],
      newRunIds: results.map((r) => r.run.id),
    };
  }

  // 5. inspect
  private async inspect(id: string): Promise<string> {
    const record = this.rec(id);
    if (record.inspection) return "already inspected";
    const { branch } = record.change!;
    const checks: CheckOutcome[] = [];
    try {
      checks.push(...(await this.evidenceChecks(id, record, 1)));
    } catch (error) {
      if (!(error instanceof MissingEvidenceError)) throw error;
      this.conclude(id, "YOUR_CALL", error.message);
      return `evidence missing: ${error.message}`;
    }
    const diff = await this.d.checkout.diff(branch, this.d.config.baseRef);
    checks.push(checkDiff(diff));
    const bug = await this.plantBug(id, record, diff);
    checks.push(bug.check);
    const inspection: InspectionResult = {
      pass: checks.every((check) => check.pass),
      checks,
      bug: bug.report ? { file: bug.report.file, description: bug.report.description } : null,
      suspicions: bug.report?.suspicions ?? [],
    };
    this.d.store.update(id, (r) => {
      r.inspection = inspection;
    });
    if (bug.needsPerson) {
      this.conclude(id, "YOUR_CALL", `no planted bug reached the test step: ${bug.check.detail}`);
    } else if (!inspection.pass) {
      this.concludeInspection(id, checks);
    }
    return inspection.pass ? "the checks of round 1 hold" : `failed: ${checks.filter((c) => !c.pass).map((c) => c.name).join(", ")}`;
  }

  /** The same tests passed and the same code was covered, in one round's runs, old against new. */
  private async evidenceChecks(id: string, record: ExperimentRecord, roundNo: number): Promise<CheckOutcome[]> {
    const round = record.rounds.find((r) => r.round === roundNo)!;
    const target = this.targetOf(record, roundNo);
    const label = this.nodeLabel(record, roundNo);
    const read = async <T>(runIds: number[], get: (run: RunInfo) => Promise<T>): Promise<T[]> => {
      const out: T[] = [];
      for (const runId of runIds) out.push(await get(await this.d.gh.getRun(runId)));
      return out;
    };
    const evidence = (run: RunInfo) => this.d.timekeeper.evidence(run, target.evidenceRegex);
    const coverage = (run: RunInfo) => this.d.timekeeper.coverage(run, target.coverageRegex);
    const oldEvidence = (await read(round.oldRunIds, evidence)).map((parts) => parts.map((p) => p.evidence));
    const newEvidence = (await read(round.newRunIds, evidence)).map((parts) => parts.map((p) => p.evidence));
    const oldCoverage = await read(round.oldRunIds, coverage);
    const newCoverage = await read(round.newRunIds, coverage);
    this.saveEvidence(id, round, { oldEvidence, newEvidence, oldCoverage, newCoverage });
    const rename = (check: CheckOutcome): CheckOutcome => ({ ...check, name: `${check.name}${label}` });
    return [rename(compareTests(oldEvidence, newEvidence)), rename(compareCoverage(oldCoverage, newCoverage, target.driverDir))];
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
        writeFileSync(join(dir, `round${round.round}-${side}-${runId}-evidence.json`), JSON.stringify(evidence[i]));
        writeFileSync(join(dir, `round${round.round}-${side}-${runId}-lcov.info`), (coverage[i] ?? []).join("\n"));
      });
    };
    write("old", round.oldRunIds, data.oldEvidence, data.oldCoverage);
    write("new", round.newRunIds, data.newEvidence, data.newCoverage);
  }

  /**
   * The Inspector describes a bug; the Mechanic plants it on a throwaway branch; the changed job must fail in its test step.
   * A bug that fails the build says nothing: ask for a different one once, then a person decides.
   */
  private async plantBug(id: string, record: ExperimentRecord, diff: string): Promise<{ check: CheckOutcome; report: BugReport | null; needsPerson: boolean }> {
    const { pick } = record.pick!;
    const target = this.targetOf(record, 1);
    const weight = this.d.config.jobsPerRun(target.only) * (pick.modification.split ?? 1);
    const avoid: string[] = [];
    const stopped: string[] = [];
    let report: BugReport | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const suffix = attempt === 1 ? "" : `-${attempt}`;
      const cached = this.rec(id).intents[`bug${suffix}`];
      if (cached !== undefined) {
        report = JSON.parse(cached) as BugReport;
      } else {
        const before = this.d.inspector.costUsd;
        report = await this.d.inspector.describeBug({ diff, driverDir: target.driverDir, only: target.only, avoid });
        this.d.ledger.record(`${id}/inspector${suffix}`, this.d.inspector.costUsd - before, "omega");
        this.d.store.intents(id).set(`bug${suffix}`, JSON.stringify(report));
      }
      const bugBranch = `${record.change!.branch}-bug${suffix}`;
      await this.d.checkout.prepareBranch(bugBranch, record.change!.branch);
      const sessionId = `${id}-plant${suffix}`;
      const outcome = await this.d.mechanic.run({
        sessionId,
        prompt: `Plant this bug on this throwaway branch. Edit only ${report.file}. ${report.instruction}`,
        cwd: this.d.checkout.dir(),
      });
      this.trackCost(id, `plant${suffix}`, outcome);
      if (!outcome.ok) {
        return { check: { name: "planted-bug-caught", pass: false, detail: outcome.problem ?? "the Mechanic could not plant the bug" }, report, needsPerson: true };
      }
      await this.d.checkout.commitAndPush(bugBranch, `Planted bug (never merged)\n\nTirion-Session: ${sessionId}`);
      const [result] = await this.d.timekeeper.runMany([{ ref: bugBranch, only: target.only, label: `${id}/plant${suffix}`, jobs: weight }]);
      if (!result!.noResult) return { check: checkPlantedBug(result!.run.conclusion, result!.testFailed, result!.run.url), report, needsPerson: false };
      // The job and step that made the run no result (outside the tests), not just the first failed step.
      const why = result!.noResultReason ?? result!.run.conclusion ?? "unknown";
      // The Inspector's prompt gets its own whole description; the record and the report get the short form.
      avoid.push(`"${report.description}" failed before the tests ran (${why}); choose a bug that compiles and only breaks behaviour`);
      stopped.push(`${report.file}: ${shortSummary(report.description)} (${why}; ${result!.run.url})`);
    }
    return {
      check: { name: "planted-bug-caught", pass: false, detail: `neither planted bug reached the test step: ${stopped.join("; ")}` },
      report,
      needsPerson: true,
    };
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
    const said = await this.announce(id);
    if (said !== null) this.d.log.event(id, "pull-request", said, done.change?.pr.url);
    const estimate = done.pick ? `${Math.round(done.pick.estimateMs / 1000)}s` : "none";
    const measured = done.rounds.map((r) => (r.newMedianMs === null ? "n/a" : `${Math.round(r.newMedianMs / 1000)}s vs ${Math.round((r.oldMedianMs ?? 0) / 1000)}s`)).join(", ") || "none";
    return `${done.verdict}: estimate ${estimate}, measured ${measured}`;
  }

  /**
   * The crew looks after its own pull request once there is a verdict. One comment with a hidden marker, posted only if the
   * marker is not there yet (a restart reads the comments first); a THROWN_OUT pull request is then closed if it is still open,
   * and its branch stays. A KEPT one was merged in step 7, so its comment follows the merge. Null when there is no pull request.
   * An intent is recorded before each write. A failure that a repeat cannot cure is logged and does not undo the verdict.
   */
  private async announce(id: string): Promise<string | null> {
    const record = this.rec(id);
    const pr = record.change?.pr;
    if (pr === undefined) return null;
    const marker = verdictMarker(id);
    const did: string[] = [];
    try {
      if (!(await this.d.gh.listComments(pr.number)).some((body) => body.includes(marker))) {
        this.d.store.intents(id).set("verdict-comment", new Date().toISOString());
        await this.d.gh.postComment(pr.number, verdictComment(record, id));
        did.push("commented");
      }
      if (record.verdict === "THROWN_OUT") {
        this.d.store.intents(id).set("verdict-close", new Date().toISOString());
        await this.d.gh.closePullRequest(pr.number);
        did.push("closed if open");
      }
    } catch (error) {
      if (isTransient(error)) throw error; // a restart from the checkpoint repeats this step, and reads the comments first
      return `could not look after pull request #${pr.number}: ${(error as Error).message}`;
    }
    return `pull request #${pr.number}: ${did.join(", ") || "already commented"}`;
  }
}

/** The hidden line that says this experiment's verdict is already on its pull request. */
export const verdictMarker = (id: string): string => `<!-- pit-crew:${id}:verdict -->`;

const clip = (text: string, max = 400): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The comment for a pull request: the verdict, the reason, the links to the runs and the Inspector's checks, and what is asked of a person. */
export function verdictComment(record: ExperimentRecord, id: string): string {
  const verdict = record.verdict ?? "YOUR_CALL";
  const out = [verdictMarker(id), `**Pit Crew: ${verdict}** (${id})`, ""];
  if (record.pick) out.push(`Idea: ${record.pick.pick.idea}`);
  out.push(`Reason: ${record.verdictReason ?? "none given"}`);
  if (verdict === "KEPT") {
    out.push("", "Measured result:");
    for (const round of record.rounds) out.push(`- Round ${round.round}: ${round.reason}`);
    out.push("The pull request is merged.");
  } else if (verdict === "THROWN_OUT") {
    out.push("", "This pull request is closed without a merge; its branch is kept.");
  } else {
    out.push(
      "",
      verdict === "BLOCKED"
        ? "What the crew needs from you: decide whether to fix the failing gate findings by hand and merge this pull request, or to close it."
        : "What the crew needs from you: decide whether this change should be kept. Read the reason above, then merge this pull request, close it, or leave it for the crew to try again.",
      "This pull request stays open.",
    );
  }
  const runs = [...new Set(record.rounds.flatMap((round) => round.runUrls))];
  if (runs.length > 0) out.push("", "Runs:", ...runs.map((url) => `- ${url}`));
  const checks = record.inspection?.checks ?? [];
  if (checks.length > 0) out.push("", "Inspector's checks:", ...checks.map((check) => `- ${check.name}: ${check.pass ? "passed" : "FAILED"}: ${clip(check.detail)}`));
  return out.join("\n");
}
