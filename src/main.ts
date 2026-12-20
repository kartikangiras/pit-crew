import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { Analyst, InspectorAgent, modelFromEnv } from "./agents.ts";
import { modelKeyNames, runCheck, type Io } from "./check.ts";
import { FORK_DIR, budgetFrom, realConfig } from "./config.ts";
import { Experiment, type ExperimentDeps } from "./experiment.ts";
import { GitHubRest } from "./github/rest.ts";
import { GitCheckout, hasGit } from "./git.ts";
import { Mechanic } from "./mechanic.ts";
import { CostLedger, EventLog, ExperimentStore, RunDir } from "./store.ts";
import { Timekeeper } from "./timekeeper/timekeeper.ts";
import { RealTirion } from "./tirion-launcher.ts";
import { byCode, readJson, redactSecrets, secretsOf } from "./util.ts";
import { runExperiment } from "./workflow.ts";

export const USAGE = `usage: pnpm run crew -- --check
       pnpm run crew -- --once [--idea "<text>"]

  --check   check the settings, Tirion, the token's rights on GitHub and SonarQube; writes nothing
  --once    run one experiment from pick to record, or finish the unfinished one
  --idea    a suggestion for the Analyst (with --once)`;

export interface Args {
  mode: "check" | "once";
  idea?: string;
}

export class UsageError extends Error {}

const MAX_IDEA = 500;

/** `--check`, or `--once` with an optional `--idea <text>`. A lone `--` (from `pnpm run crew -- …`) is ignored. */
export function parseArgs(argv: readonly string[]): Args {
  let mode: Args["mode"] | undefined;
  let idea: string | undefined;
  const setMode = (next: Args["mode"]) => {
    if (mode !== undefined && mode !== next) throw new UsageError("choose --check or --once, not both");
    mode = next;
  };
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--check") setMode("check");
    else if (arg === "--once") setMode("once");
    else if (arg === "--idea" || arg.startsWith("--idea=")) {
      const value = arg === "--idea" ? args[++i] : arg.slice("--idea=".length);
      if (value === undefined || value.trim() === "") throw new UsageError("--idea needs some text");
      idea = value.replace(/\s+/g, " ").trim();
      if (idea.length > MAX_IDEA) throw new UsageError(`--idea is longer than ${MAX_IDEA} characters`);
    } else throw new UsageError(`unknown argument ${arg}`);
  }
  if (mode === undefined) throw new UsageError("choose --check or --once");
  if (idea !== undefined && mode !== "once") throw new UsageError("--idea goes with --once");
  return { mode, ...(idea === undefined ? {} : { idea }) };
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
/** The night's folder, such as `2026-12-19`, in local time. */
export const dateOf = (now: Date): string => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
/**
 * A new experiment's id, such as `exp-20261219-231501`. It holds the date, so it is unique across nights: the Tirion
 * session ids are made from it (`<id>-change`, `<id>-fix-1`, …) and `--resume-existing` would continue an old session
 * of the same name. It fits Tirion's rule for session ids (letters, digits, `.`, `_`, `-`; at most 128 characters).
 */
export const newId = (now: Date): string => `exp-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

/**
 * The newest experiment, over every night's folder, that has not finished: it has a record but no `finished` checkpoint.
 * A restart after midnight finds it in the folder of the night it started.
 */
export function findUnfinished(runsRoot: string): { date: string; id: string } | null {
  if (!existsSync(runsRoot)) return null;
  const experiments: { date: string; id: string }[] = [];
  for (const date of readdirSync(runsRoot)) {
    const dir = join(runsRoot, date, "experiments");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json") || file.endsWith(".checkpoint.json")) continue;
      const id = file.slice(0, -".json".length);
      const saved = readJson<{ checkpoint?: { phase?: string } }>(join(dir, `${id}.checkpoint.json`));
      if (saved?.checkpoint?.phase !== "finished") experiments.push({ date, id });
    }
  }
  experiments.sort((a, b) => byCode(b.id, a.id)); // newest first
  return experiments[0] ?? null;
}

export interface BuildContext {
  /** The folder of the night this experiment belongs to. */
  runDir: RunDir;
  runsRoot: string;
  idea?: string;
}

export type DepsFactory = (context: BuildContext) => Promise<ExperimentDeps>;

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
    const gh = new GitHubRest({ token, ...(options.apiBase ? { apiBase: options.apiBase } : {}), ...(options.sonarBase ? { sonarBase: options.sonarBase } : {}) });
    return {
      gh,
      checkout: new GitCheckout(forkDir, token),
      // Tirion's result files go in runs/<date>/tirion, which git ignores. Tirion gets no GITHUB_TOKEN.
      // TIRION_BIN may come from either; Tirion's environment is this process's own, as when it is run by hand.
      mechanic: new Mechanic(new RealTirion({ bin: env.TIRION_BIN?.trim() || undefined, env: options.processEnv ?? process.env, secrets: secretsOf(env) }), { resultsDir: runDir.tirionDir(), pollMs: 15_000 }),
      timekeeper: new Timekeeper(gh, { maxJobs: config.maxJobs, intents: store.runIntents(), pollMs: 15_000, visibleWithinMs: 180_000 }),
      analyst: new Analyst(model),
      inspector: new InspectorAgent(model),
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
