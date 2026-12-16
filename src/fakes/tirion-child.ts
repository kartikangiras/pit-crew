// The detached process behind FakeTirion. It keeps working when the process that launched it is killed.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeJsonAtomic } from "../util.ts";

interface Args {
  sessionId: string;
  prompt: string;
  cwd: string;
  resultFile: string;
  stateDir: string;
  script: string;
  delayMs: number;
}

const args = JSON.parse(process.argv[2]!) as Args;
const sessionFile = join(args.stateDir, "sessions", `${args.sessionId}.json`);
const lock = join(args.stateDir, "locks", `${args.sessionId}.pid`);
const log = (type: string) =>
  appendFileSync(join(args.stateDir, "sessions.jsonl"), `${JSON.stringify({ type, sessionId: args.sessionId, pid: process.pid })}\n`);

mkdirSync(dirname(sessionFile), { recursive: true });
mkdirSync(dirname(lock), { recursive: true });
writeFileSync(lock, String(process.pid));
log(existsSync(sessionFile) ? "resume" : "start");
writeJsonAtomic(sessionFile, { sessionId: args.sessionId, startedBy: process.pid });

await new Promise((resolve) => setTimeout(resolve, args.delayMs));
const script = (await import(pathToFileURL(args.script).href)) as {
  edit(
    prompt: string,
    cwd: string,
    sessionId: string,
  ): Promise<{ exitCode?: number; status?: string; denials?: number; usdMicros?: number | null } | void>;
};
const outcome = (await script.edit(args.prompt, args.cwd, args.sessionId)) ?? {};
mkdirSync(dirname(args.resultFile), { recursive: true });
// The result file has the shape of Tirion 0.5.0's `--format result-json`: `denials` is a number.
const exitCode = outcome.exitCode ?? 0;
const status = outcome.status ?? (exitCode === 0 ? "completed" : exitCode === 143 ? "cancelled" : "failed");
const usage = exitCode === 0 ? { turn: { estimated_usd_micros: outcome.usdMicros === undefined ? 72_000 : outcome.usdMicros } } : exitCode === 143 ? { turn: { estimated_usd_micros: null } } : {};
writeJsonAtomic(args.resultFile, {
  exit_code: exitCode,
  outcome: { status },
  tools: { calls: 2, successes: 2, errors: 0, denials: outcome.denials ?? 0 },
  usage,
});
log("finish");
rmSync(lock, { force: true });
process.exit(exitCode);
