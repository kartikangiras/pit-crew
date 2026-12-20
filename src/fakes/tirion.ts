import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TirionExit, TirionLaunch, TirionLauncher } from "../mechanic.ts";
import { readJsonLines, writeJsonAtomic } from "../util.ts";

export interface FakeTirionOptions {
  /** Where the fake keeps its sessions, locks and log. */
  stateDir: string;
  /** A module that exports `edit(prompt, cwd, sessionId)`, which does the work in the checkout. */
  script: string;
  /** How long a session takes, so a test can kill us while Tirion is still working. */
  delayMs?: number;
  /** A session does not finish until this file exists. */
  holdFile?: string;
}

export interface SessionEvent {
  type: "start" | "resume" | "finish";
  sessionId: string;
  pid: number;
}

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "tirion-child.ts");

export const lockFile = (stateDir: string, sessionId: string): string => join(stateDir, "locks", `${sessionId}.pid`);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A stand-in for `tirion --session-id … --resume-existing --result-file …`, as tested on Tirion 0.5.0:
 *  - the work runs in a detached process, so it carries on when we are killed and still writes its result file;
 *  - launching an id that is still running exits 1 with "runs in another Tirion process";
 *  - launching an id whose process was killed continues the old session.
 */
export class FakeTirion implements TirionLauncher {
  private readonly o: FakeTirionOptions;

  constructor(options: FakeTirionOptions) {
    this.o = options;
    mkdirSync(join(options.stateDir, "locks"), { recursive: true });
  }

  sessionLog(): SessionEvent[] {
    return readJsonLines<SessionEvent>(join(this.o.stateDir, "sessions.jsonl"));
  }

  async launch(launch: TirionLaunch): Promise<TirionExit> {
    const lock = lockFile(this.o.stateDir, launch.sessionId);
    if (existsSync(lock) && alive(Number(readFileSync(lock, "utf8")))) {
      // Real Tirion 0.5.0 also writes its result file for this refused launch, over the path the running one will use.
      writeJsonAtomic(launch.resultFile, {
        exit_code: 1,
        outcome: { status: "failed" },
        tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
        usage: {},
      });
      return { exitCode: 1, stdout: "", stderr: `session ${launch.sessionId} runs in another Tirion process` };
    }
    const child = spawn(
      process.execPath,
      [CHILD, JSON.stringify({ ...launch, stateDir: this.o.stateDir, script: this.o.script, delayMs: this.o.delayMs ?? 0, ...(this.o.holdFile === undefined ? {} : { holdFile: this.o.holdFile }) })],
      { detached: true, stdio: "ignore" },
    );
    return new Promise((resolve) => {
      child.once("exit", (code) => resolve({ exitCode: code ?? 143, stdout: "", stderr: "" }));
    });
  }
}
