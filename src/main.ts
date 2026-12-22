import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { Analyst, InspectorAgent, Reporter, modelFromEnv } from "./agents.ts";
import { modelKeyNames, runCheck, type Io } from "./check.ts";
import { FORK_DIR, budgetFrom, realConfig } from "./config.ts";
import { Experiment } from "./experiment.ts";
import { GitHubRest } from "./github/rest.ts";
import { GitCheckout, hasGit } from "./git.ts";
import { Mechanic } from "./mechanic.ts";
import { runNight } from "./night.ts";
import { parseClock } from "./night-state.ts";
import { dateOf, findUnfinished, newId, type BuildContext, type DepsFactory } from "./runs.ts";
import { CostLedger, EventLog, ExperimentStore, RunDir } from "./store.ts";
import { Timekeeper } from "./timekeeper/timekeeper.ts";
import { RealTirion } from "./tirion-launcher.ts";
import { redactSecrets, secretsOf } from "./util.ts";
import { runExperiment } from "./workflow.ts";

export { dateOf, findUnfinished, newId, type BuildContext, type DepsFactory };

export const USAGE = `usage: pnpm run crew -- --check
       pnpm run crew -- --once [--idea "<text>"]
       pnpm run crew -- --hours <h>
       pnpm run crew -- --until HH:MM

  --check   check the settings, Tirion, the token's rights on GitHub and SonarQube; writes nothing
  --once    run one experiment from pick to record, or finish the unfinished one
  --idea    a suggestion for the Analyst (with --once)
  --hours   the overnight loop: experiments one after another for this many hours (or until the budget is spent),
            then the end-of-night comparison and the morning report; the same command after a kill carries on
  --until   the same, until the next HH:MM in local time`;

export interface Args {
  mode: "check" | "once" | "night";
  idea?: string;
  /** The overnight loop's length, with mode night. */
  hours?: number;
  until?: string;
}

export const MAX_HOURS = 48;

export class UsageError extends Error {}

const MAX_IDEA = 500;

/** The value of `--name value` or `--name=value`; moves `i` past a separate value. */
function valueOf(args: readonly string[], i: number, name: string): { value: string | undefined; next: number } {
  const arg = args[i]!;
  return arg === name ? { value: args[i + 1], next: i + 1 } : { value: arg.slice(name.length + 1), next: i };
}

/** `--check`, `--once` with an optional `--idea <text>`, or `--hours <h>` / `--until HH:MM`. A lone `--` (from `pnpm run crew -- …`) is ignored. */
export function parseArgs(argv: readonly string[]): Args {
  let mode: Args["mode"] | undefined;
  let idea: string | undefined;
  let hours: number | undefined;
  let until: string | undefined;
  const setMode = (next: Args["mode"]) => {
    if (mode !== undefined && mode !== next) throw new UsageError("choose one of --check, --once, --hours or --until, not several");
    mode = next;
  };
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--check") setMode("check");
    else if (arg === "--once") setMode("once");
    else if (arg === "--hours" || arg.startsWith("--hours=")) {
      setMode("night");
      const { value, next } = valueOf(args, i, "--hours");
      i = next;
      const parsed = Number(value);
      if (value === undefined || value.trim() === "" || !Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_HOURS) throw new UsageError(`--hours needs a number above 0 and at most ${MAX_HOURS}`);
      if (hours !== undefined || until !== undefined) throw new UsageError("choose --hours or --until, once");
      hours = parsed;
    } else if (arg === "--until" || arg.startsWith("--until=")) {
      setMode("night");
      const { value, next } = valueOf(args, i, "--until");
      i = next;
      if (value === undefined || parseClock(value.trim()) === null) throw new UsageError("--until needs a time of day such as 06:30");
      if (hours !== undefined || until !== undefined) throw new UsageError("choose --hours or --until, once");
      until = value.trim();
    } else if (arg === "--idea" || arg.startsWith("--idea=")) {
      const value = arg === "--idea" ? args[++i] : arg.slice("--idea=".length);
      if (value === undefined || value.trim() === "") throw new UsageError("--idea needs some text");
      idea = value.replace(/\s+/g, " ").trim();
      if (idea.length > MAX_IDEA) throw new UsageError(`--idea is longer than ${MAX_IDEA} characters`);
    } else throw new UsageError(`unknown argument ${arg}`);
  }
  if (mode === undefined) throw new UsageError("choose --check, --once, --hours or --until");
  if (idea !== undefined && mode !== "once") throw new UsageError("--idea goes with --once");
  return { mode, ...(idea === undefined ? {} : { idea }), ...(hours === undefined ? {} : { hours }), ...(until === undefined ? {} : { until }) };
}

export interface RealOptions {
  /** This process's environment with the settings file on top: for GitHub and Omega's model. */
  env: NodeJS.ProcessEnv;
  /** This process's own environment, which Tirion gets (without the GitHub token) and nothing from the settings file. Default process.env. */
  processEnv?: NodeJS.ProcessEnv;
  forkDir?: string;
  /** For tests: a local server instead of api.github.com and sonarcloud.io. */
  apiBase?: string;
  sonarBase?: string;
}

/** The real clients: GitHub for the fork, Tirion in the fork's checkout, Omega's model, the real config. */
export function realDeps(options: RealOptions): DepsFactory {
  const { env } = options;
  return async ({ runDir, runsRoot, idea }) => {
    const token = env.GITHUB_TOKEN?.trim();
    if (!token) throw new Error("GITHUB_TOKEN is not set");
    const model = modelFromEnv(env);
    const keys = modelKeyNames(model.id);
    if (!keys.some((name) => env[name]?.trim())) throw new Error(`${keys.join(" or ")} is not set (the model's key)`);
    const forkDir = resolve(options.forkDir ?? FORK_DIR); // other processes get it as their working directory
    if (!hasGit(forkDir)) throw new Error(`${forkDir} is not a git checkout of the fork`);
    const config = realConfig(env, { runsRoot, ...(idea === undefined ? {} : { idea }) });
    const store = new ExperimentStore(runDir);
    const gh = new GitHubRest({ token, branchPrefix: config.branchPrefix, ...(options.apiBase ? { apiBase: options.apiBase } : {}), ...(options.sonarBase ? { sonarBase: options.sonarBase } : {}) });
    return {
      gh,
      checkout: new GitCheckout(forkDir, token),
      // Tirion's result files go in runs/<date>/tirion, which git ignores. Tirion gets no GITHUB_TOKEN.
      // TIRION_BIN may come from either; Tirion's environment is this process's own, as when it is run by hand.
      mechanic: new Mechanic(new RealTirion({ bin: env.TIRION_BIN?.trim() || undefined, env: options.processEnv ?? process.env, secrets: secretsOf(env) }), { resultsDir: runDir.tirionDir(), pollMs: 15_000 }),
      timekeeper: new Timekeeper(gh, { maxJobs: config.maxJobs, intents: store.runIntents(), pollMs: 15_000, visibleWithinMs: 360_000 }),
      analyst: new Analyst(model),
      inspector: new InspectorAgent(model),
      reporter: new Reporter(model),
      store,
      ledger: new CostLedger(runDir, budgetFrom(env)),
      log: new EventLog(runDir),
      runDir,
      config,
    };
  };
}

export interface OnceOptions {
  runsRoot: string;
  now: () => Date;
  idea?: string;
  io: Io;
  build: DepsFactory;
}

/**
 * One experiment, from pick to record. An unfinished experiment, from this night or an earlier one, is finished first
 * in the folder where it began; otherwise a new one starts. The record exists before the first step, so a kill at any
 * moment leaves something for the next start to find.
 */
export async function runOnce(options: OnceOptions): Promise<ExperimentRecordSummary> {
  // Absolute, once: result files and folders go to other processes, which run in other directories.
  const runsRoot = resolve(options.runsRoot);
  const found = findUnfinished(runsRoot);
  const now = options.now();
  const date = found?.date ?? dateOf(now);
  const id = found?.id ?? newId(now);
  const deps = await options.build({ runDir: new RunDir(join(runsRoot, date)), runsRoot, ...(options.idea === undefined ? {} : { idea: options.idea }) });
  if (!found) deps.store.update(id, () => {});
  options.io.out(found ? `finishing the unfinished experiment ${id} (begun on ${date})` : `starting experiment ${id} (runs/${date})`);
  const record = await runExperiment(new Experiment(deps), deps.runDir, id, () => deps.store.load(id));
  return {
    id,
    date,
    verdict: record.verdict ?? "none",
    reason: record.verdictReason ?? "",
    pullRequest: record.change?.pr.url ?? null,
    costUsd: deps.ledger.totalUsd(),
  };
}

export interface ExperimentRecordSummary {
  id: string;
  date: string;
  verdict: string;
  reason: string;
  pullRequest: string | null;
  costUsd: number;
}

export interface MainOptions {
  env?: NodeJS.ProcessEnv;
  /** The settings file. Default `.env`; null for none. Its values never reach a log. */
  envFile?: string | null;
  io?: Io;
  runsRoot?: string;
  now?: () => Date;
  fetch?: typeof fetch;
  apiBase?: string;
  sonarBase?: string;
  forkDir?: string;
  /** For tests: fakes instead of the real clients. */
  build?: DepsFactory;
  /** For tests: the overnight loop's waits between restarts. */
  sleep?: (ms: number) => Promise<void>;
}

/** The settings file, then the real environment on top of it (as Node's --env-file does). */
export function withEnvFile(env: NodeJS.ProcessEnv, file: string | null): NodeJS.ProcessEnv {
  if (file === null || !existsSync(file)) return env;
  return { ...parseEnv(readFileSync(file, "utf8")), ...env };
}

export async function main(argv: readonly string[], options: MainOptions = {}): Promise<number> {
  const io = options.io ?? { out: (line: string) => process.stdout.write(`${line}\n`) };
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.out(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const ownEnv = options.env ?? process.env;
  const env = withEnvFile(ownEnv, options.envFile === undefined ? ".env" : options.envFile);
  const secrets = secretsOf(env);
  if (args.mode === "check") {
    return runCheck({ env, processEnv: ownEnv, io, forkDir: resolve(options.forkDir ?? FORK_DIR), fetch: options.fetch, apiBase: options.apiBase, sonarBase: options.sonarBase });
  }
  if (args.mode === "night") {
    try {
      const result = await runNight({
        runsRoot: resolve(options.runsRoot ?? "runs"),
        spec: { ...(args.hours === undefined ? {} : { hours: args.hours }), ...(args.until === undefined ? {} : { until: args.until }) },
        now: options.now ?? (() => new Date()),
        io,
        redact: (text) => redactSecrets(text, secrets),
        build: options.build ?? realDeps({ env, processEnv: ownEnv, forkDir: resolve(options.forkDir ?? FORK_DIR), apiBase: options.apiBase, sonarBase: options.sonarBase }),
        ...(options.sleep ? { sleep: options.sleep } : {}),
      });
      io.out(`morning report: ${result.morning}`);
      return result.code;
    } catch (error) {
      io.out(`FAIL  ${redactSecrets((error as Error).message, secrets)}`);
      return 1;
    }
  }
  try {
    const summary = await runOnce({
      runsRoot: resolve(options.runsRoot ?? "runs"),
      now: options.now ?? (() => new Date()),
      io,
      build: options.build ?? realDeps({ env, processEnv: ownEnv, forkDir: resolve(options.forkDir ?? FORK_DIR), apiBase: options.apiBase, sonarBase: options.sonarBase }),
      ...(args.idea === undefined ? {} : { idea: args.idea }),
    });
    io.out(redactSecrets(`${summary.id}: ${summary.verdict}${summary.reason ? ` - ${summary.reason}` : ""}`, secrets));
    if (summary.pullRequest) io.out(`pull request: ${summary.pullRequest}`);
    io.out(`spent so far: $${summary.costUsd.toFixed(2)}; log: runs/${summary.date}/log.md`);
    return 0;
  } catch (error) {
    io.out(`FAIL  ${redactSecrets((error as Error).message, secrets)}`);
    return 1;
  }
}

// Started as a program (`node src/main.ts`), not imported by a test.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) {
  process.exit(await main(process.argv.slice(2)));
}
