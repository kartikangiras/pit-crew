import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Resolve `path` and return it only if it lies inside `root` (or is `root`); throw otherwise. `..` cannot escape. */
export function resolveInside(root: string, path: string): string {
  const base = resolve(root);
  const full = resolve(path);
  const rel = relative(base, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`path ${JSON.stringify(path)} is outside ${base}`);
  return full;
}

/** Tirion's own session id rule: ASCII letters, digits, `.`, `_`, `-`; starts with a letter or digit; at most 128 characters. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSessionId(sessionId: string): string {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) throw new Error(`invalid session id ${JSON.stringify(sessionId)}`);
  return sessionId;
}

export interface ChildPaths {
  sessionFile: string;
  lock: string;
  logFile: string;
  resultFile: string;
}

/** Every path the fake Tirion child writes, checked to be inside `root`. Throws on any other. */
export function childPaths(args: { sessionId: string; stateDir: string; resultFile: string }, root: string): ChildPaths {
  const id = assertSessionId(args.sessionId);
  const stateDir = resolveInside(root, args.stateDir);
  return {
    sessionFile: resolveInside(root, join(stateDir, "sessions", `${id}.json`)),
    lock: resolveInside(root, join(stateDir, "locks", `${id}.pid`)),
    logFile: resolveInside(root, join(stateDir, "sessions.jsonl")),
    resultFile: resolveInside(root, args.resultFile),
  };
}

/** Orders strings by their characters' code units, so `2026-12-20` and `exp-20261220-180430` sort as they always did. */
export const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The first sentence of a text, on one line, at most `max` characters (cut with an ellipsis). The full text stays where it was written. */
export function shortSummary(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const stop = flat.indexOf(". ");
  const first = stop < 0 ? flat : flat.slice(0, stop + 1);
  return first.length <= max ? first : `${first.slice(0, max - 1).trimEnd()}…`;
}

/** Whole lines, joined with " | ", that fit in `max` characters; from the start or the end. A single longer line is cut. */
function fitLines(lines: string[], max: number, fromEnd: boolean): string {
  const picked: string[] = [];
  let used = 0;
  for (const line of fromEnd ? [...lines].reverse() : lines) {
    const extra = line.length + (picked.length > 0 ? 3 : 0);
    if (used + extra > max) break;
    picked.push(line);
    used += extra;
  }
  if (picked.length === 0) {
    const line = (fromEnd ? lines[lines.length - 1] : lines[0]) ?? "";
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  }
  return (fromEnd ? picked.reverse() : picked).join(" | ");
}

/**
 * What a program said on stderr, for an error message: the lines that begin with `error:` (at most `max` characters, whole
 * lines), or, when there are none, the last lines that fit. Never a tail cut in the middle of a word.
 */
export function stderrSummary(stderr: string, max = 300): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const errors = lines.filter((line) => line.toLowerCase().startsWith("error:"));
  return errors.length > 0 ? fitLines(errors, max, false) : fitLines(lines, max, true);
}

/** The values that must never be printed: the GitHub token and every key, token, secret or password in the environment. */
export function secretsOf(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name, value]) => value && (name === "GITHUB_TOKEN" || name === "GH_TOKEN" || /(_API_KEY|_AUTH_TOKEN|_SECRET|_PASSWORD)$/.test(name)))
    .map(([, value]) => value as string);
}

/** Replace every secret in `text` by `[redacted]`, so an error message or a log line never carries one. */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out;
}

/** Write JSON to a temporary name, then rename it, so a kill never leaves half a file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

/** Write text to a temporary name, then rename it, so a kill never leaves half a file. */
export function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null; // a torn or foreign file counts as absent
  }
}

export function appendJsonLine(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

export function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

/** Seeded random numbers (mulberry32), so a simulation can be repeated exactly. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
