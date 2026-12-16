import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJson, sleep } from "./util.ts";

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

/** The parts of Tirion's `--format result-json` output that we read. */
export interface TirionResult {
  tools?: { denials?: unknown[] };
  usage?: { turn?: { estimated_usd_micros?: number } };
  [key: string]: unknown;
}

export interface MechanicOutcome {
  sessionId: string;
  ok: boolean;
  /** Why the run cannot be trusted: a denied command, a timeout, an error. */
  problem: string | null;
  costMicros: number;
  denials: unknown[];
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
    for (;;) {
      const done = this.readResult(task.sessionId, resultFile);
      if (done !== null) return done;
      const exit = await this.launcher.launch({ ...task, resultFile });
      if (exit.exitCode === 0) {
        const result = this.readResult(task.sessionId, resultFile);
        return result ?? this.failed(task.sessionId, "Tirion exited 0 but wrote no result file");
      }
      if (exit.exitCode === 1 && ANOTHER_PROCESS.test(`${exit.stderr}\n${exit.stdout}`)) {
        // Tirion is still running from before we were killed. Wait and look again.
        if (this.options.now() - started > this.options.maxWaitMs) return this.failed(task.sessionId, "gave up waiting for the running Tirion");
        await this.options.sleep(this.options.pollMs);
        continue;
      }
      if (exit.exitCode === 75 && retries < this.options.maxRetries) {
        retries++; // the model connection dropped; safe to repeat
        continue;
      }
      if (exit.exitCode === 143) return this.failed(task.sessionId, "Tirion ran out of time");
      return this.failed(task.sessionId, `Tirion exited ${exit.exitCode}: ${exit.stderr.trim().slice(-300)}`);
    }
  }

  private readResult(sessionId: string, resultFile: string): MechanicOutcome | null {
    if (!existsSync(resultFile)) return null;
    const result = readJson<TirionResult>(resultFile);
    if (result === null) return null; // torn write: treat as not there yet
    const denials = result.tools?.denials ?? [];
    return {
      sessionId,
      ok: denials.length === 0,
      problem: denials.length === 0 ? null : `Tirion was denied ${denials.length} command(s); a person must decide`,
      costMicros: result.usage?.turn?.estimated_usd_micros ?? 0,
      denials,
    };
  }

  private failed(sessionId: string, problem: string): MechanicOutcome {
    return { sessionId, ok: false, problem, costMicros: 0, denials: [] };
  }
}
