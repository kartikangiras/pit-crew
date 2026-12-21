import { existsSync } from "node:fs";
import { join } from "node:path";
import { TransientError } from "./transient.ts";
import { readJson, sleep, stderrSummary } from "./util.ts";

export interface TirionLaunch {
  sessionId: string;
  prompt: string;
  /** The Mechanic's own checkout, inside this project. */
  cwd: string;
  resultFile: string;
}

export interface TirionExit {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs `tirion --prompt … --session-id … --resume-existing --result-file …` as a supervised worker. */
export interface TirionLauncher {
  launch(launch: TirionLaunch): Promise<TirionExit>;
}

/** The parts of Tirion 0.5.0's `--format result-json` file that we read. `denials` is a count, not a list. */
export interface TirionResult {
  exit_code?: number;
  outcome?: { status?: string };
  /** Why the session ended, such as `permission_fail`. */
  exit_classification?: string;
  tools?: { calls?: number; successes?: number; errors?: number; denials?: number };
  usage?: { turn?: { estimated_usd_micros?: number | null } };
}

export interface MechanicOutcome {
  sessionId: string;
  ok: boolean;
  /** Why the run cannot be trusted: a denied command, a timeout, an error. */
  problem: string | null;
  costMicros: number;
  denials: number;
}

export interface MechanicOptions {
  /** Where result files go. */
  resultsDir: string;
  /** Waits between looks at a Tirion that is still running. */
  pollMs?: number;
  maxWaitMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * The ground rules every task gets, in front of its text. Tirion runs with fail-on-ask, so a command it is not allowed
 * (an install, a test run) ends the session; the crew commits, pushes and tests on GitHub, so it needs none of them.
 */
export const GROUND_RULES = [
  "Ground rules (they apply to the task below):",
  "You work in a checkout of kartikangiras/typeorm with no network and no installed packages.",
  "Make the change with your edit tools only, in the files the task needs (find them by reading and searching), and nothing else.",
  "Do not run pnpm, npm, npx, node, git or any build, test, install or network command, and do not delete files:",
  "the crew commits, pushes and runs CI on GitHub, which is where the change is tested.",
  "Read and search with the file tools rather than the shell.",
  "If the shell is needed, use only plain read-only commands, with no $(...), backticks, eval, xargs or interpreters.",
  "When the edit is made, stop and say which files you changed.",
].join("\n");

/**
 * Added to the change and fix tasks whenever the pick delays jobs. A sleep inside a job holds that job's machine for the whole
 * wait, and the crew rejects it before the gate.
 */
export const DELAY_NOTE = [
  "How to delay a job: only by making it depend (`needs:`) on a short timer job, a separate job that only waits (no checkout, no test step, steps that only wait).",
  "Never put sleep, Start-Sleep or timeout inside a job that checks out the code or runs tests: it would hold that job's machine for the whole wait.",
  "TypeORM's test jobs are matrix calls of reusable workflows, so delaying some matrix entries means giving them their own call, with its own `needs:`.",
].join("\n");

/** The task text for a pick: its prompt, and the delay note when it delays jobs. */
export const taskFor = (pick: { prompt: string; modification?: { readyAfterMs?: number } }): string =>
  (pick.modification?.readyAfterMs ?? 0) > 0 ? `${pick.prompt}\n\n${DELAY_NOTE}` : pick.prompt;

/** The prompt Tirion gets: the ground rules, then the task text. */
export const withGroundRules = (task: string): string => `${GROUND_RULES}\n\nTask:\n${task}`;

/** Said when the same session is resumed after the permission policy refused one of its requests. */
export const RESUME_NOTICE = [
  "A request of yours was refused by the permission policy (for example a shell command with $(...) or backticks, a pipe into an interpreter, or any command that is not plain and read-only).",
  "Do the task with the edit and file tools only, and without that kind of command. The ground rules and the full task follow again.",
].join("\n");

/** The prompt of the one resume: the notice, then the ground rules and the full task. */
export const resumePrompt = (task: string): string => `${RESUME_NOTICE}\n\n${withGroundRules(task)}`;

/** What Tirion's own result file says about why it ended, when it says. `permission_fail`: a request was refused under fail-on-ask. */
export const PERMISSION_FAIL = "permission_fail";

/** The refusal as Tirion words it on stderr, for when there is no result file to say so. */
function saysPermissionRefused(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("requested permission") || lower.includes("explicit non-interactive choice") || lower.includes("fail-on-ask");
}

export const ANOTHER_PROCESS = /runs in another Tirion process/i;

/** The Mechanic: Tirion run headless, with a fixed session id so a restart never starts a second one. */
export class Mechanic {
  private readonly launcher: TirionLauncher;
  private readonly options: Required<MechanicOptions>;

  constructor(launcher: TirionLauncher, options: MechanicOptions) {
    this.launcher = launcher;
    this.options = {
      pollMs: 5_000,
      maxWaitMs: 35 * 60_000,
      maxRetries: 2,
      sleep,
      now: Date.now,
      ...options,
    };
  }

  resultFile(sessionId: string): string {
    return join(this.options.resultsDir, `${sessionId}.result.json`);
  }

  /** Make the change in `cwd`. Looks for a finished result first, so finished work never runs twice. */
  async run(task: { sessionId: string; prompt: string; cwd: string }): Promise<MechanicOutcome> {
    const resultFile = this.resultFile(task.sessionId);
    const started = this.options.now();
    let retries = 0;
    // One resume at most, in the same session. The result file is what a restart sees: if it says the permission policy
    // refused a request and the work is not done, the resume is the next launch, and a second refusal is final.
    let resumed = false;
    let prompt = withGroundRules(task.prompt);
    for (;;) {
      const done = this.readResult(task.sessionId, resultFile);
      if (done !== null) return done;
      if (!resumed && this.classification(resultFile) === PERMISSION_FAIL) {
        resumed = true;
        prompt = resumePrompt(task.prompt);
      }
      const exit = await this.launcher.launch({ ...task, prompt, resultFile });
      if (exit.exitCode === 0) {
        const result = this.readResult(task.sessionId, resultFile);
        if (result !== null) return result;
        const said = stderrSummary(exit.stderr); // the launcher has already redacted it
        return this.failed(task.sessionId, `Tirion exited 0 but its result file ${resultFile} does not say completed${said ? `; stderr ended: ${said}` : ""}`);
      }
      if (exit.exitCode === 1 && ANOTHER_PROCESS.test(`${exit.stderr}\n${exit.stdout}`)) {
        // Tirion is still running from before we were killed. Wait and look again.
        if (this.options.now() - started > this.options.maxWaitMs) return this.failed(task.sessionId, "gave up waiting for the running Tirion");
        await this.options.sleep(this.options.pollMs);
        continue;
      }
      if (exit.exitCode === 1 && this.refusedByPermission(resultFile, exit)) {
        const said = stderrSummary(exit.stderr);
        if (resumed) return this.failed(task.sessionId, `Tirion exited 1: ${said} (the permission policy refused a request again after the session was resumed once)`);
        resumed = true;
        prompt = resumePrompt(task.prompt);
        continue;
      }
      if (exit.exitCode === 75) {
        if (retries >= this.options.maxRetries) {
          // Not a verdict on the work: the experiment's step is repeated from its checkpoint, and this session continues.
          throw new TransientError(`Tirion exited 75 (the model connection was lost) ${retries + 1} times: ${stderrSummary(exit.stderr)}`);
        }
        retries++; // the model connection dropped; safe to repeat
        continue;
      }
      if (exit.exitCode === 143) return this.failed(task.sessionId, "Tirion ran out of time");
      return this.failed(task.sessionId, `Tirion exited ${exit.exitCode}: ${stderrSummary(exit.stderr)}`);
    }
  }

  private classification(resultFile: string): string | undefined {
    return existsSync(resultFile) ? readJson<TirionResult>(resultFile)?.exit_classification : undefined;
  }

  /** The result file's `exit_classification` when it has one; otherwise what stderr says. */
  private refusedByPermission(resultFile: string, exit: TirionExit): boolean {
    const classification = this.classification(resultFile);
    if (classification !== undefined) return classification === PERMISSION_FAIL;
    return saysPermissionRefused(`${exit.stderr}\n${exit.stdout}`);
  }

  /**
   * A result file is not proof that the work is done: failed and timed-out runs write one, and so does a launch
   * that is refused because the session still runs, over the same path. The work is done only when
   * `exit_code` is 0 and `outcome.status` is `completed`. Any other file means "not done yet".
   */
  private readResult(sessionId: string, resultFile: string): MechanicOutcome | null {
    if (!existsSync(resultFile)) return null;
    const result = readJson<TirionResult>(resultFile);
    if (result === null) return null; // torn write
    if (result.exit_code !== 0 || result.outcome?.status !== "completed") return null;
    const denials = result.tools?.denials ?? 0;
    return {
      sessionId,
      ok: denials === 0,
      problem: denials === 0 ? null : `Tirion was denied ${denials} command(s); a person must decide`,
      costMicros: result.usage?.turn?.estimated_usd_micros ?? 0,
      denials,
    };
  }

  private failed(sessionId: string, problem: string): MechanicOutcome {
    return { sessionId, ok: false, problem, costMicros: 0, denials: 0 };
  }
}
