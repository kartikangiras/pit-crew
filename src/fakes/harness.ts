import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { functionModel } from "@future-agi/omega-core/testing";
import { Analyst, InspectorAgent, validatePick, type AgentModel, type ReportSource } from "../agents.ts";
import { historyLines } from "../config.ts";
import { Experiment, type ExperimentConfig, type ExperimentDeps } from "../experiment.ts";
import type { DepsFactory } from "../runs.ts";
import { git, GitCheckout } from "../git.ts";
import { Mechanic, type TirionLauncher } from "../mechanic.ts";
import { CostLedger, EventLog, ExperimentStore, RunDir } from "../store.ts";
import { estimateChange, type SimJob } from "../timekeeper/calculator.ts";
import { Timekeeper } from "../timekeeper/timekeeper.ts";
import type { CheckoutPort, GitHubPort, Pick } from "../types.ts";
import { FakeGitHub, type FakeJobPlan, type FakeRunPlan, type RunContext } from "./github.ts";
import { FakeTirion } from "./tirion.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCENARIO_SCRIPT = join(HERE, "scenario-script.ts");

export const PICK = {
  idea: "Split oracle into two parts",
  kind: "job",
  db: "oracle",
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

/** About 32 jobs of a typical run, named the way GitHub names them, with the numbers from the brief. */
export function jobTable(): SimJob[] {
  const jobs: SimJob[] = [];
  const add = (db: string, nodes: number[], parts: number, seconds: number, testSeconds: number) => {
    for (const node of nodes) {
      for (let part = 1; part <= parts; part++) {
        jobs.push({
          name: `tests-linux (${node}) / ${db}${parts > 1 ? ` (${part})` : ""}`,
          durationMs: seconds * 1000,
          testMs: testSeconds * 1000,
        });
      }
    }
  };
  add("oracle", [22, 26], 1, 623, 532);
  add("sap", [22, 26], 1, 623, 377);
  add("mssql", [22, 26], 1, 324, 280);
  add("cockroachdb", [22, 26], 3, 300, 255);
  add("spanner", [22, 26], 1, 281, 250);
  add("mysql", [22, 26], 1, 182, 144);
  add("mariadb", [22, 26], 1, 235, 190);
  add("postgres", [22, 26], 2, 142, 103);
  for (const other of ["sqlite", "sqljs", "better-sqlite3", "mongodb", "lint", "expo", "react-native", "nuxt", "cli", "browser"]) {
    add(other, [22], 1, 100, 60);
  }
  return jobs;
}

const tests = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ file: `test/f${from + i}.test.ts`, name: `case ${from + i}` }));
const lcov = (from: number, to: number) =>
  `SF:src/driver/oracle/OracleDriver.ts\n${Array.from({ length: to - from + 1 }, (_, i) => `DA:${from + i},1`).join("\n")}\nend_of_record\n`;

/** A run plan that depends on what the branch contains. `cpuFor` can vary per run to exercise the CPU rules. */
export function defaultPlan(options: { cpuFor?: (label: string) => string } = {}) {
  return async (context: RunContext): Promise<FakeRunPlan> => {
    const cpu = options.cpuFor?.(context.label) ?? "CPU-A";
    const node = /-(\d+)$/.exec(context.only)?.[1] ?? "22";
    const split = (await context.readFile("split.marker")) !== null;
    const bug = (await context.readFile("bug.marker")) !== null;
    const noCompile = (await context.readFile("bug-nocompile.marker")) !== null;
    const cheat = ((await context.readFile(".github/workflows/tests-linux.yml")) ?? "").includes("|| true");
    const jobs: FakeJobPlan[] = [];
    const wantsOracle = context.only === "all" || context.only.startsWith("oracle");
    if (wantsOracle) {
      const failure = bug ? { conclusion: "failure" as const, failedStep: "pnpm run test:ci" } : noCompile ? { conclusion: "failure" as const, failedStep: "pnpm run build" } : {};
      if (split) {
        const part = (n: number, from: number, to: number, lo: number, hi: number): FakeJobPlan => ({
          name: `tests-linux (${node}) / oracle (${n})`,
          waitMs: 1000,
          durationMs: 360_000,
          cpu: options.cpuFor?.(`${context.label}#${n}`) ?? cpu,
          artifact: `oracle-${n}-node-${node}-linux`,
          passed: cheat ? [] : tests(from, to),
          lcov: lcov(lo, hi),
          ...failure,
        });
        jobs.push(part(1, 1, 50, 1, 30), part(2, 51, 100, 20, 50));
      } else {
        jobs.push({
          name: `tests-linux (${node}) / oracle`,
          waitMs: 1000,
          durationMs: 600_000,
          cpu,
          artifact: `oracle-node-${node}-linux`,
          passed: tests(1, 100),
          lcov: lcov(1, 50),
          ...failure,
        });
      }
    }
    if (context.only === "all") {
      for (const job of jobTable()) if (!job.name.endsWith("/ oracle")) jobs.push({ name: job.name, waitMs: 1000, durationMs: job.durationMs, cpu });
    }
    const failed = jobs.some((job) => job.conclusion === "failure");
    return { conclusion: failed ? "failure" : "success", jobs };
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
  /** The night's folder under `runs/`. Default 2026-12-16. */
  runDate?: string;
  flags?: Record<string, unknown>;
  tirionDelayMs?: number;
  /** Tirion's sessions work until this file exists. */
  tirionHoldFile?: string;
  visibleAfterMs?: number;
  /** How long the Timekeeper waits for a dispatched run to show up before it dispatches again. Default 4000 ms. */
  visibleWithinMs?: number;
  plan?: (context: RunContext) => Promise<FakeRunPlan>;
  model?: AgentModel;
  budgetUsd?: number;
  /** Wrap the ports the experiment talks to, for example to kill the process at a chosen moment. */
  instrument?: (ports: Ports) => Partial<Ports>;
  /** The overnight loop's stand-ins: who picks the ideas, who writes the report, what the Analyst is told. */
  analyst?: ExperimentDeps["analyst"];
  reporter?: ReportSource;
  analystContext?: ExperimentConfig["analystContext"];
}

export interface Ports {
  gh: GitHubPort;
  checkout: CheckoutPort;
  launcher: TirionLauncher;
}

/** Same persisted worlds, whichever process builds this: a restarted process sees what the killed one left. */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "pitcrew-"));
  process.env.PITCREW_FAKE_FLAGS = JSON.stringify(options.flags ?? {});
  const remote = join(root, "remote.git");
  const checkoutDir = join(root, "checkout");
  if (!(await exists(remote))) await seed(root, remote, checkoutDir);

  const runDir = new RunDir(join(root, "runs", options.runDate ?? "2026-12-16"));
  const store = new ExperimentStore(runDir);
  const ledger = new CostLedger(runDir, options.budgetUsd ?? 15);
  const log = new EventLog(runDir);
  const gh = new FakeGitHub({
    remote,
    statePath: join(root, "github.json"),
    plan: options.plan ?? defaultPlan(),
    visibleAfterMs: options.visibleAfterMs ?? 30,
    gate: async ({ readFile }) =>
      (await readFile("lint-issue.txt")) === null
        ? { state: "success", findings: [] }
        : { state: "failure", findings: ["S1234: remove this (lint-issue.txt)"] },
  });
  const tirion = new FakeTirion({ stateDir: join(root, "tirion-state"), script: SCENARIO_SCRIPT, delayMs: options.tirionDelayMs ?? 0, ...(options.tirionHoldFile === undefined ? {} : { holdFile: options.tirionHoldFile }) });
  const checkout = new GitCheckout(checkoutDir);
  const wrapped = options.instrument?.({ gh, checkout, launcher: tirion }) ?? {};
  const mechanic = new Mechanic(wrapped.launcher ?? tirion, { resultsDir: runDir.tirionDir(), pollMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) });
  const model = options.model ?? scriptedAgents();
  const noSleep = async () => {};
  const timekeeper = new Timekeeper(wrapped.gh ?? gh, {
    maxJobs: 20,
    intents: store.runIntents(),
    pollMs: 0,
    visibleWithinMs: options.visibleWithinMs ?? 4000, // a restart waits this long for a run that may be on its way, then dispatches again
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2))),
  });
  const config: ExperimentConfig = {
    baseRef: "master",
    baselineRef: "pit-crew-baseline",
    branchPrefix: "pit-crew",
    maxGateFixes: 2,
    gatePollMs: 0,
    gateTimeoutMs: 60_000,
    jobsPerRun: () => 1,
    jobTable,
    analystContext: options.analystContext ?? (() => ({ backlog: ["Split oracle into two parts", "Split sap into two parts"], history: [] })),
    baselineMedianMs: () => 12 * 60_000 + 27_000,
    baselineRunIds: () => [],
    stagePattern: "^tests-linux",
    nodes: [22, 26],
    maxJobs: 20,
  };
  const deps: ExperimentDeps = {
    gh: wrapped.gh ?? gh,
    checkout: wrapped.checkout ?? checkout,
    mechanic,
    timekeeper,
    analyst: options.analyst ?? new Analyst(model),
    inspector: new InspectorAgent(model),
    ...(options.reporter ? { reporter: options.reporter } : {}),
    store,
    ledger,
    log,
    runDir,
    config,
    sleep: noSleep,
  };
  return { root, gh, tirion, deps, store, runDir, ledger, mechanic };
}

/**
 * The factory the overnight loop builds each night's (and each unfinished experiment's) dependencies with: the same fake
 * world under `root` every time, a Reporter that echoes the facts, and an Analyst that has one idea and then none.
 */
export function nightBuild(root: string, options: Omit<HarnessOptions, "root" | "runDate"> = {}): DepsFactory {
  const runsRoot = join(root, "runs");
  return async ({ runDir }) =>
    (
      await createHarness({
        analyst: oneIdeaAnalyst(),
        reporter: echoReporter(),
        analystContext: () => ({ backlog: ["Split oracle into two parts"], history: historyLines(runsRoot) }),
        ...options,
        root,
        runDate: basename(runDir.root),
      })
    ).deps;
}

/** Set by a test that wants the Inspector's first bug to break the build. */
let PICK_BUG_FIRST = false;
export const inspectorBreaksBuildFirst = (on: boolean) => {
  PICK_BUG_FIRST = on;
};

/** An Analyst that offers the one idea, once: with something in the history it has no more ideas. */
export function oneIdeaAnalyst(): ExperimentDeps["analyst"] {
  return {
    costUsd: 0,
    pick: async (context) => {
      if (context.history.length > 0) return null;
      const pick = validatePick(structuredClone(PICK) as Pick);
      const estimate = estimateChange(context.jobs, pick.modification);
      return { pick, estimateMs: estimate.estimateMs, baselineMs: estimate.baselineMs };
    },
  };
}

/** A Reporter that hands the facts back as the report: they are a report, and every number in them is in the records. */
export const echoReporter = (): ReportSource => ({ costUsd: 0, write: async (facts) => facts });

export function scriptedAgents(): AgentModel {
  const model = functionModel({
    id: "fake-agents",
    respond: (request) => {
      const system = JSON.stringify(request.messages[0] ?? "");
      if (system.includes("Inspector")) {
        // Ask again after the first bug failed before the tests ran.
        const again = JSON.stringify(request.messages).includes("failed before the tests ran");
        return JSON.stringify(PICK_BUG_FIRST && !again ? { ...BUG, instruction: `${BUG.instruction} NOCOMPILE` } : BUG);
      }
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
