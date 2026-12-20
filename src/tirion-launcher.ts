import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { TirionExit, TirionLaunch, TirionLauncher } from "./mechanic.ts";
import { redactSecrets, secretsOf } from "./util.ts";

/** Tirion's own limit for one session, in seconds (`--timeout`). */
export const TIRION_TIMEOUT_SECONDS = 1800;

/** What Tirion must never see: the token that can push to the fork. */
const WITHHELD = ["GITHUB_TOKEN", "GH_TOKEN"];

export interface TirionLauncherOptions {
  /** The `tirion` program: TIRION_BIN, else `tirion` from PATH. */
  bin?: string;
  /** Environment to start from. Default: this process's. */
  env?: NodeJS.ProcessEnv;
  /** Tirion's `--timeout`, in seconds. Default 1800. */
  timeoutSeconds?: number;
  /**
   * How long we wait, beyond Tirion's own timeout, before we stop the process ourselves. Tirion ends its session at its
   * timeout and exits 143; this only catches a process that hangs afterwards. Default 2 minutes.
   */
  graceMs?: number;
  /** Values to blank out of what Tirion said, besides the keys in its own environment. */
  secrets?: string[];
}

/** The environment Tirion gets: ours, without the GitHub token. */
export function tirionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of WITHHELD) delete clean[name];
  return clean;
}

/** Tirion's arguments for one session: fixed, in this order, and no shell. */
export function tirionArgs(launch: TirionLaunch, timeoutSeconds = TIRION_TIMEOUT_SECONDS): string[] {
  return [
    "--prompt",
    launch.prompt,
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(timeoutSeconds),
    "--format",
    "result-json",
    "--result-file",
    launch.resultFile,
    "--session-id",
    launch.sessionId,
    "--resume-existing",
  ];
}

const KEEP = 64 * 1024;
const tail = (text: string): string => (text.length > KEEP ? text.slice(-KEEP) : text);

/**
 * The real Tirion as the Mechanic's worker: `tirion --prompt … --session-id … --resume-existing --result-file …`, started
 * in the Mechanic's checkout. Tirion's exit code is handed on as it is (0 done, 1 failed or refused, 75 connection lost,
 * 143 timeout); the Mechanic decides what each means.
 */
export class RealTirion implements TirionLauncher {
  private readonly options: TirionLauncherOptions;

  constructor(options: TirionLauncherOptions = {}) {
    this.options = options;
  }

  launch(launch: TirionLaunch): Promise<TirionExit> {
    const env = this.options.env ?? process.env;
    const seconds = this.options.timeoutSeconds ?? TIRION_TIMEOUT_SECONDS;
    const bin = this.options.bin ?? env.TIRION_BIN ?? "tirion";
    // Tirion runs in another directory and resolves a relative path from there, so it gets absolute ones, resolved here.
    const cwd = resolvePath(launch.cwd);
    const resultFile = resolvePath(launch.resultFile);
    const secrets = [...secretsOf(env), ...(this.options.secrets ?? [])];
    const say = (text: string) => redactSecrets(text, secrets);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: `the checkout ${cwd} does not exist` });
    }
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let stopped = false;
      const child = spawn(bin, tirionArgs({ ...launch, resultFile }, seconds), { cwd, env: tirionEnv(env), stdio: ["ignore", "pipe", "pipe"] });
      const watchdog = setTimeout(() => {
        stopped = true;
        child.kill("SIGTERM");
      }, seconds * 1000 + (this.options.graceMs ?? 120_000));
      child.stdout.on("data", (chunk: Buffer) => (stdout = tail(stdout + chunk.toString("utf8"))));
      child.stderr.on("data", (chunk: Buffer) => (stderr = tail(stderr + chunk.toString("utf8"))));
      child.once("error", (error) => {
        clearTimeout(watchdog);
        resolve({ exitCode: 1, stdout: say(stdout), stderr: say(`could not start ${bin}: ${error.message}`) });
      });
      child.once("close", (code, signal) => {
        clearTimeout(watchdog);
        // Stopped by a signal (ours after the time ran out, or someone else's): the same as Tirion's own timeout.
        resolve({ exitCode: code ?? (stopped || signal !== null ? 143 : 1), stdout: say(stdout), stderr: say(stderr) });
      });
    });
  }
}
