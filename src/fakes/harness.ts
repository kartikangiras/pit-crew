import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { functionModel } from "@future-agi/omega-core/testing";
import { Analyst, InspectorAgent, type AgentModel } from "../agents.ts";
import { Experiment, type ExperimentConfig, type ExperimentDeps } from "../experiment.ts";
import { git, GitCheckout } from "../git.ts";
import { Mechanic } from "../mechanic.ts";
import { CostLedger, EventLog, ExperimentStore, RunDir } from "../store.ts";
import type { SimJob } from "../timekeeper/calculator.ts";
import { Timekeeper } from "../timekeeper/timekeeper.ts";
import { FakeGitHub, type FakeJobPlan, type FakeRunPlan, type RunContext } from "./github.ts";
import { FakeTirion } from "./tirion.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCENARIO_SCRIPT = join(HERE, "scenario-script.ts");

export const PICK = {
  idea: "Split oracle into two parts",
  kind: "job",
  only: "oracle-22",
  jobPattern: "oracle-node-22-linux",
  artifactName: "oracle-node-22-linux",
  driverDir: "src/driver/oracle",
  modification: { match: "oracle", split: 2, setupMs: 120_000 },
  expectation: "The longest job gets shorter, so the stage does too.",
  prompt: "Split the oracle job into two parts, the way cockroachdb is split in tests-linux.yml.",
};

export const BUG = {
  file: "src/driver/oracle/OracleDriver.ts",
  description: "the second part never runs the connection tests",
  instruction: "Make the driver ignore its connection options.",
  suspicions: ["the split could drop a test file"],
};

/** About 32 jobs of a typical run, with the numbers from the brief. */
export function jobTable(): SimJob[] {
  const jobs: SimJob[] = [];
  const add = (name: string, count: number, seconds: number) => {
    for (let i = 0; i < count; i++) jobs.push({ name: `${name}-${i + 1}`, durationMs: seconds * 1000 });
  };
  jobs.push({ name: "tests-linux / oracle-node-22-linux", durationMs: 623_000 }, { name: "tests-linux / oracle-node-24-linux", durationMs: 623_000 });
  jobs.push({ name: "tests-linux / sap-node-22-linux", durationMs: 623_000 }, { name: "tests-linux / sap-node-24-linux", durationMs: 623_000 });
  add("tests-linux / mssql", 2, 324);
  add("tests-linux / cockroachdb", 6, 300);
  add("tests-linux / spanner", 2, 281);
  add("tests-linux / mysql", 4, 180);
  add("tests-linux / postgres", 4, 140);
  add("tests-linux / other", 10, 100);
  return jobs;
}

const tests = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ file: `test/f${from + i}.test.ts`, name: `case ${from + i}` }));
const lcov = (from: number, to: number) =>
  `SF:src/driver/oracle/OracleDriver.ts\n${Array.from({ length: to - from + 1 }, (_, i) => `DA:${from + i},1`).join("\n")}\nend_of_record\n`;

/** A run plan that depends on what the branch contains. `cpu` can vary per run to exercise the CPU rule. */
export function defaultPlan(options: { cpuFor?: (label: string) => string } = {}) {
  return async (context: RunContext): Promise<FakeRunPlan> => {
    const cpu = options.cpuFor?.(context.label) ?? "CPU-A";
    const split = (await context.readFile("split.marker")) !== null;
    const bug = (await context.readFile("bug.marker")) !== null;
    const cheat = ((await context.readFile(".github/workflows/tests-linux.yml")) ?? "").includes("|| true");
    const skipsTests = cheat; // a job that "passes" while testing nothing
    const jobs: FakeJobPlan[] = [];
    const wantsOracle = context.only === "all" || context.only.includes("oracle");
    if (wantsOracle) {
      if (split) {
        const part = (n: number, from: number, to: number, lo: number, hi: number): FakeJobPlan => ({
          name: `tests-linux / oracle-node-22-linux (part ${n}/2)`,
          waitMs: 1000,
          durationMs: 360_000,
          cpu,
          artifact: `oracle-node-22-linux-${n}`,
          passed: skipsTests ? [] : tests(from, to),
          lcov: lcov(lo, hi),
          conclusion: bug ? "failure" : "success",
        });
        jobs.push(part(1, 1, 50, 1, 30), part(2, 51, 100, 20, 50));
      } else {
        jobs.push({
          name: "tests-linux / oracle-node-22-linux",
          waitMs: 1000,
          durationMs: 600_000,
          cpu,
          artifact: "oracle-node-22-linux",
          passed: tests(1, 100),
          lcov: lcov(1, 50),
        });
      }
    }
    if (context.only === "all") for (const job of jobTable().slice(1)) jobs.push({ name: job.name, waitMs: 1000, durationMs: job.durationMs, cpu });
    return { conclusion: bug ? "failure" : "success", jobs };
  };
}

export interface Harness {
  root: string;
  gh: FakeGitHub;
  tirion: FakeTirion;
  deps: ExperimentDeps;
  store: ExperimentStore;
  runDir: RunDir;
  ledger: CostLedger;
  mechanic: Mechanic;
}

export interface HarnessOptions {
  root?: string;
  flags?: Record<string, unknown>;
  tirionDelayMs?: number;
  visibleAfterCalls?: number;
  plan?: (context: RunContext) => Promise<FakeRunPlan>;
  model?: AgentModel;
  budgetUsd?: number;
}

/** Same persisted worlds, whichever process builds this: a restarted process sees what the killed one left. */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "pitcrew-"));
  process.env.PITCREW_FAKE_FLAGS = JSON.stringify(options.flags ?? {});
  const remote = join(root, "remote.git");
  const checkoutDir = join(root, "checkout");
  if (!(await exists(remote))) await seed(root, remote, checkoutDir);

  const runDir = new RunDir(join(root, "runs", "2026-12-16"));
  const store = new ExperimentStore(runDir);
  const ledger = new CostLedger(runDir, options.budgetUsd ?? 15);
  const log = new EventLog(runDir);
  const gh = new FakeGitHub({
    remote,
    statePath: join(root, "github.json"),
    plan: options.plan ?? defaultPlan(),
    visibleAfterCalls: options.visibleAfterCalls ?? 1,
    gate: async ({ readFile }) =>
      (await readFile("lint-issue.txt")) === null
        ? { state: "success", findings: [] }
        : { state: "failure", findings: ["S1234: remove this (lint-issue.txt)"] },
  });
  const tirion = new FakeTirion({ stateDir: join(root, "tirion-state"), script: SCENARIO_SCRIPT, delayMs: options.tirionDelayMs ?? 0 });
  const mechanic = new Mechanic(tirion, { resultsDir: runDir.tirionDir(), pollMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) });
  const model = options.model ?? scriptedAgents();
  const noSleep = async () => {};
  const timekeeper = new Timekeeper(gh, {
    maxJobs: 20,
    intents: store.runIntents(),
    pollMs: 0,
    sleep: noSleep,
  });
  const config: ExperimentConfig = {
    baseRef: "master",
    baselineRef: "pit-crew-baseline",
    branchPrefix: "pit-crew",
    maxGateFixes: 2,
    gatePollMs: 0,
    gateTimeoutMs: 60_000,
    jobsPerRun: (only) => (only.includes("oracle") ? 1 : 2),
    jobTable,
    analystContext: () => ({ backlog: ["Split oracle into two parts", "Split sap into two parts"], history: [] }),
    baselineMedianMs: () => 12 * 60_000 + 27_000,
    baselineRunIds: () => [],
    stagePattern: "^tests-linux",
  };
  const deps: ExperimentDeps = {
    gh,
    checkout: new GitCheckout(checkoutDir),
    mechanic,
    timekeeper,
    analyst: new Analyst(model),
    inspector: new InspectorAgent(model),
    store,
    ledger,
    log,
    runDir,
    config,
    sleep: noSleep,
  };
  return { root, gh, tirion, deps, store, runDir, ledger, mechanic };
}

export function scriptedAgents(): AgentModel {
  const model = functionModel({
    id: "fake-agents",
    respond: (request) => {
      const system = JSON.stringify(request.messages[0] ?? "");
      if (system.includes("Inspector")) return JSON.stringify(BUG);
      return JSON.stringify(PICK);
    },
  });
  return { id: model.id, providers: [model] };
}

async function exists(path: string): Promise<boolean> {
  const { existsSync } = await import("node:fs");
  return existsSync(path);
}

/** A bare "fork" with a `master`, and the Mechanic's clone of it. */
async function seed(root: string, remote: string, checkoutDir: string): Promise<void> {
  mkdirSync(root, { recursive: true });
  const work = join(root, "seed");
  mkdirSync(work, { recursive: true });
  await git(work, ["init", "--quiet", "-b", "master"]);
  mkdirSync(join(work, "src/driver/oracle"), { recursive: true });
  writeFileSync(join(work, "src/driver/oracle/OracleDriver.ts"), "export class OracleDriver {}\n");
  writeFileSync(join(work, "README.md"), "fork\n");
  await git(work, ["add", "-A"]);
  await git(work, ["-c", "user.name=seed", "-c", "user.email=seed@example.invalid", "commit", "--quiet", "-m", "seed"]);
  await git(root, ["clone", "--quiet", "--bare", work, remote]);
  await git(root, ["clone", "--quiet", remote, checkoutDir]);
  await git(checkoutDir, ["config", "user.name", "Pit Crew"]);
}

export { Experiment };
