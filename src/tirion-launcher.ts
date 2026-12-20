import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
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

/** The last 64 KB of a file, as text; empty when there is none. */
function tailOf(file: string): string {
  try {
    const size = statSync(file).size;
    const length = Math.min(size, KEEP);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    return buffer.toString("utf8");
  } catch {
    return "";
  }
}

/**
 * The real Tirion as the Mechanic's worker: `tirion --prompt … --session-id … --resume-existing --result-file …`, started
 * in the Mechanic's checkout. Tirion's exit code is handed on as it is (0 done, 1 failed or refused, 75 connection lost,
 * 143 timeout); the Mechanic decides what each means.
 *
 * It survives our own kill -9, the way the fake does: Tirion starts in its own process group (detached), and its stdout and
 * stderr go to files next to the result file, not to pipes that would break when we die. A restarted crew launches the same
 * session id again and gets either "runs in another Tirion process" (it is still working: the Mechanic waits) or the
 * finished result file.
 */
export class RealTirion implements TirionLauncher {
  private readonly options: TirionLauncherOptions;
  private launches = 0;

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
    // One pair of files for each launch: a refused launch must not read what a running session wrote before.
    this.launches += 1;
    const stamp = `${Date.now()}-${process.pid}-${this.launches}`;
    // Next to the result file (the Mechanic's folder always exists); never create that folder here, Tirion decides about it.
    const base = existsSync(dirname(resultFile)) ? resultFile : join(tmpdir(), basename(resultFile));
    const outFile = `${base}.${stamp}.stdout`;
    const errFile = `${base}.${stamp}.stderr`;
    const outFd = openSync(outFile, "a");
    const errFd = openSync(errFile, "a");
    return new Promise((resolve) => {
      let stopped = false;
      const child = spawn(bin, tirionArgs({ ...launch, resultFile }, seconds), { cwd, env: tirionEnv(env), detached: true, stdio: ["ignore", outFd, errFd] });
      closeSync(outFd); // the child has its own copies
      closeSync(errFd);
      const finish = (exitCode: number, extra = "") => {
        clearTimeout(watchdog);
        const out = say(tailOf(outFile));
        const err = say(`${tailOf(errFile)}${extra}`);
        rmSync(outFile, { force: true });
        rmSync(errFile, { force: true });
        resolve({ exitCode, stdout: out, stderr: err });
      };
      const watchdog = setTimeout(() => {
        stopped = true;
        try {
          process.kill(-child.pid!, "SIGTERM"); // the whole group: Tirion and what it started
        } catch {
          child.kill("SIGTERM");
        }
      }, seconds * 1000 + (this.options.graceMs ?? 120_000));
      child.once("error", (error) => finish(1, `could not start ${bin}: ${error.message}`));
      child.once("close", (code, signal) => {
        // Stopped by a signal (ours after the time ran out, or someone else's): the same as Tirion's own timeout.
        finish(code ?? (stopped || signal !== null ? 143 : 1));
      });
    });
  }
}
