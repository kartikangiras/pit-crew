// The work of the detached process behind FakeTirion, kept here so tests can run it in-process.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { childPaths, writeJsonAtomic } from "../util.ts";

export interface ChildArgs {
  sessionId: string;
  prompt: string;
  cwd: string;
  resultFile: string;
  stateDir: string;
  script: string;
  delayMs: number;
  /** The session works until this file exists: a test decides when it ends, with no timer to race. */
  holdFile?: string;
}

interface ScriptOutcome {
  exitCode?: number;
  status?: string;
  denials?: number;
  usdMicros?: number | null;
}

/**
 * Runs one fake Tirion session and returns the exit code. It writes only inside `root`: a path or session id
 * outside it is refused with a message on stderr, code 1, before any file call.
 */
export async function runFakeTirionChild(args: ChildArgs, root: string): Promise<number> {
  let paths;
  try {
    paths = childPaths(args, root);
  } catch (error) {
    process.stderr.write(`tirion-child: refused: ${(error as Error).message}\n`);
    return 1;
  }
  const { sessionFile, lock, logFile, resultFile } = paths;
  const log = (type: string) => appendFileSync(logFile, `${JSON.stringify({ type, sessionId: args.sessionId, pid: process.pid })}\n`);

  mkdirSync(dirname(sessionFile), { recursive: true });
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, String(process.pid));
  log(existsSync(sessionFile) ? "resume" : "start");
  writeJsonAtomic(sessionFile, { sessionId: args.sessionId, startedBy: process.pid });

  await new Promise((resolve) => setTimeout(resolve, args.delayMs));
  while (args.holdFile !== undefined && !existsSync(args.holdFile)) await new Promise((resolve) => setTimeout(resolve, 5));
  const script = (await import(pathToFileURL(args.script).href)) as {
    edit(prompt: string, cwd: string, sessionId: string): Promise<ScriptOutcome | void>;
  };
  const outcome = (await script.edit(args.prompt, args.cwd, args.sessionId)) ?? {};
  mkdirSync(dirname(resultFile), { recursive: true });
  // The result file has the shape of Tirion 0.5.0's `--format result-json`: `denials` is a number.
  const exitCode = outcome.exitCode ?? 0;
  const status = outcome.status ?? (exitCode === 0 ? "completed" : exitCode === 143 ? "cancelled" : "failed");
  const usage = exitCode === 0 ? { turn: { estimated_usd_micros: outcome.usdMicros === undefined ? 72_000 : outcome.usdMicros } } : exitCode === 143 ? { turn: { estimated_usd_micros: null } } : {};
  writeJsonAtomic(resultFile, {
    exit_code: exitCode,
    outcome: { status },
    tools: { calls: 2, successes: 2, errors: 0, denials: outcome.denials ?? 0 },
    usage,
  });
  log("finish");
  rmSync(lock, { force: true });
  return exitCode;
}
