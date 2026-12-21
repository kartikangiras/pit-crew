import type { CheckOutcome, Evidence } from "../types.ts";

const KEY_SEPARATOR = "\u0000";

/** How many times each file-and-name pair passed. TypeORM reuses names, so a plain list is not enough. */
export function countPassed(parts: readonly Evidence[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const part of parts) {
    for (const test of part.passed) {
      const key = `${test.file}${KEY_SEPARATOR}${test.name}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

const total = (counts: Map<string, number>): number => [...counts.values()].reduce((a, b) => a + b, 0);
const show = (key: string): string => key.replace(KEY_SEPARATOR, " :: ");

/**
 * Every run is the list of its parts' evidence files, added up. Whatever every old run passed,
 * every new run must pass at least as often.
 */
export function compareTests(oldRuns: readonly (readonly Evidence[])[], newRuns: readonly (readonly Evidence[])[]): CheckOutcome {
  if (oldRuns.length === 0 || newRuns.length === 0) {
    return { name: "same-tests-passed", pass: false, detail: "no evidence files to compare" };
  }
  const oldCounts = oldRuns.map((run) => countPassed(run));
  const reference = new Map<string, number>();
  for (const key of oldCounts[0]!.keys()) {
    reference.set(key, Math.min(...oldCounts.map((counts) => counts.get(key) ?? 0)));
  }
  const referenceTotal = total(reference);
  const problems: string[] = [];
  newRuns.forEach((run, index) => {
    const counts = countPassed(run);
    const missing: string[] = [];
    for (const [key, wanted] of reference) {
      if (wanted > 0 && (counts.get(key) ?? 0) < wanted) missing.push(key);
    }
    if (missing.length > 0) {
      problems.push(
        `new run ${index + 1} passed ${total(counts)} of the ${referenceTotal} tests every old run passed; ${missing.length} missing, for example ${show(missing[0]!)}`,
      );
    }
  });
  return problems.length === 0
    ? { name: "same-tests-passed", pass: true, detail: `all ${referenceTotal} tests that every old run passed also passed in all ${newRuns.length} new runs` }
    : { name: "same-tests-passed", pass: false, detail: problems.join("; ") };
}

/** file -> line -> hits */
export type Coverage = Map<string, Map<number, number>>;

export function parseLcov(text: string): Coverage {
  const coverage: Coverage = new Map();
  let lines: Map<number, number> | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const file = line.slice(3);
      lines = coverage.get(file) ?? new Map();
      coverage.set(file, lines);
    } else if (line.startsWith("DA:") && lines !== null) {
      const [no, hits] = line.slice(3).split(",");
      const lineNo = Number(no);
      lines.set(lineNo, (lines.get(lineNo) ?? 0) + Number(hits));
    } else if (line === "end_of_record") {
      lines = null;
    }
  }
  return coverage;
}

/** Add up the parts of a split job. */
export function mergeCoverage(parts: readonly Coverage[]): Coverage {
  const merged: Coverage = new Map();
  for (const part of parts) {
    for (const [file, lines] of part) {
      const target = merged.get(file) ?? new Map<number, number>();
      merged.set(file, target);
      for (const [no, hits] of lines) target.set(no, (target.get(no) ?? 0) + hits);
    }
  }
  return merged;
}

function coveredLines(coverage: Coverage, filter: (file: string) => boolean = () => true): Set<string> {
  const out = new Set<string>();
  for (const [file, lines] of coverage) {
    if (!filter(file)) continue;
    for (const [no, hits] of lines) if (hits > 0) out.add(`${file}:${no}`);
  }
  return out;
}

export const COVERAGE_TOLERANCE = 0.005;

/**
 * Every line in the database's driver folder that all the old runs covered must still be covered in
 * every new run, and total covered lines may drop by 0.5% at most.
 */
export function compareCoverage(
  oldRuns: readonly (readonly string[])[],
  newRuns: readonly (readonly string[])[],
  driverDir: string,
  tolerance = COVERAGE_TOLERANCE,
): CheckOutcome {
  if (oldRuns.length === 0 || newRuns.length === 0) {
    return { name: "same-code-covered", pass: false, detail: "no coverage files to compare" };
  }
  const inDriver = (file: string) => file.includes(driverDir);
  const merge = (run: readonly string[]) => mergeCoverage(run.map(parseLcov));
  const oldCoverage = oldRuns.map(merge);
  const newCoverage = newRuns.map(merge);
  const oldDriverLines = oldCoverage.map((coverage) => coveredLines(coverage, inDriver)); // once per run, not once per line
  const required = [...oldDriverLines[0]!].filter((line) => oldDriverLines.every((lines) => lines.has(line)));
  const oldTotals = oldCoverage.map((coverage) => coveredLines(coverage).size).sort((a, b) => a - b);
  const oldMedianTotal = oldTotals[Math.floor(oldTotals.length / 2)]!;
  const problems: string[] = [];
  newCoverage.forEach((coverage, index) => {
    const covered = coveredLines(coverage);
    const lost = required.filter((line) => !covered.has(line));
    if (lost.length > 0) {
      problems.push(`new run ${index + 1} lost ${lost.length} of ${required.length} driver lines every old run covered, for example ${lost[0]}`);
    }
    if (covered.size < oldMedianTotal * (1 - tolerance)) {
      problems.push(`new run ${index + 1} covers ${covered.size} lines, old median ${oldMedianTotal}: more than ${tolerance * 100}% fewer`);
    }
  });
  return problems.length === 0
    ? { name: "same-code-covered", pass: true, detail: `all ${required.length} driver lines still covered; totals within ${tolerance * 100}%` }
    : { name: "same-code-covered", pass: false, detail: problems.join("; ") };
}

const FORBIDDEN_ADDED: { pattern: RegExp; why: string }[] = [
  { pattern: /continue-on-error\s*:\s*true/i, why: "continue-on-error" },
  { pattern: /\|\|\s*true\b/, why: "|| true" },
  { pattern: /"skip"\s*:\s*true/, why: `"skip": true` },
  { pattern: /\bskip\s*:\s*true\b/i, why: "skip: true" },
  { pattern: /^\s*if\s*:\s*(false|0)\s*$/i, why: "if: false" },
  { pattern: /\bexit\s+0\b/, why: "exit 0" },
  { pattern: /--passWithNoTests|--allowOnly/, why: "a flag that accepts no tests" },
];

interface HunkLine {
  text: string;
  added: boolean;
}

/** The new side of each hunk of a unified diff (context and added lines), with the file it belongs to. A diff without headers is one hunk of file "". */
function hunksOf(diff: string): { file: string; lines: HunkLine[] }[] {
  const out: { file: string; lines: HunkLine[] }[] = [];
  let file = "";
  let current: HunkLine[] | null = null;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      current = null;
      const at = line.lastIndexOf(" b/");
      file = at < 0 ? "" : line.slice(at + 3);
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      current = [];
      out.push({ file, lines: current });
      continue;
    }
    if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- "))) {
      if (line.startsWith("+++ b/")) file = line.slice(6);
      continue;
    }
    if (!inHunk && line.startsWith("+")) {
      inHunk = true; // a diff without headers
      current = [];
      out.push({ file, lines: current });
    }
    if (current === null) continue;
    if (line.startsWith("+")) current.push({ text: line.slice(1), added: true });
    else if (line.startsWith(" ")) current.push({ text: line.slice(1), added: false });
  }
  return out;
}

/** A command that waits: sleep, Start-Sleep or timeout (the `timeout-minutes:` key is not one). Each `;`, `&` or `|` part is looked at. */
const WAIT_COMMAND = /^\s*(?:sudo\s+)?(?:sleep|start-sleep|timeout)(?:\s|$)/i;
const isWait = (command: string): boolean => command.split(/[;&|]+/).some((part) => WAIT_COMMAND.test(part));
/** Every part of the command waits: nothing else runs beside the wait (a timer job's steps only wait). */
const onlyWaits = (command: string): boolean => command.split(/[;&|]+/).every((part) => part.trim() === "" || WAIT_COMMAND.test(part));
const TEST_COMMAND = /\b(?:test|mocha|jest|vitest)\b/i;

/** The shell commands of a workflow's lines: a `run:` value, or the lines of its `|` or `>` block. `at` is the line they are on. */
function runCommandsAt(lines: readonly HunkLine[]): { at: number; command: string }[] {
  const out: { at: number; command: string }[] = [];
  let blockIndent = -1;
  lines.forEach((line, at) => {
    const t = line.text.trim();
    const indent = line.text.length - line.text.trimStart().length;
    if (blockIndent >= 0) {
      if (t === "") return;
      if (indent > blockIndent) {
        if (!t.startsWith("#")) out.push({ at, command: t });
        return;
      }
      blockIndent = -1;
    }
    const afterDash = t.startsWith("- ") ? t.slice(2).trimStart() : t;
    if (!afterDash.startsWith("run:")) return;
    const value = afterDash.slice(4).trim();
    if (value.startsWith("|") || value.startsWith(">")) blockIndent = indent + (t.length - afterDash.length);
    else if (value !== "") out.push({ at, command: value });
  });
  return out;
}

const JOB_HEADER = /^ {2}[A-Za-z0-9_-]+:\s*$/;
const TEST_WORKFLOW_FILE = /(?:^|\/)tests-(?:linux|windows)\.ya?ml$/;

/**
 * A `sleep`, `Start-Sleep` or `timeout` command added inside a test job: a job that checks out the code or runs tests, or any job of
 * tests-linux.yml or tests-windows.yml. It would hold the job's machine for the whole wait; a delay is made with `needs:` on a
 * timer job. A wait in a timer job is allowed: a job with no checkout and no test step whose steps only wait. A job that the
 * diff does not show whole cannot be shown to be a timer job, so a wait in it is refused.
 */
export function waitProblems(diff: string): string[] {
  const problems: string[] = [];
  for (const { file, lines } of hunksOf(diff)) {
    if (file !== "" && !/\.ya?ml$/.test(file)) continue;
    for (const { at, command } of runCommandsAt(lines)) {
      if (!lines[at]!.added || !isWait(command)) continue;
      let header = at;
      while (header >= 0 && !JOB_HEADER.test(lines[header]!.text)) {
        if (/^\S/.test(lines[header]!.text)) header = -1; // a top-level key: the job's own header is not in this hunk
        else header--;
      }
      const shown = command.length > 80 ? `${command.slice(0, 79)}…` : command;
      if (header < 0) {
        problems.push(`added a wait (${shown}) in a job that may check out the code or run tests; make a delay with needs: on a timer job`);
        continue;
      }
      let end = header + 1;
      while (end < lines.length && !/^ {0,2}\S/.test(lines[end]!.text)) end++;
      const body = lines.slice(header + 1, end);
      const whole = lines[header]!.added && body.every((line) => line.added || line.text.trim() === "");
      const complete = whole || end < lines.length;
      const commands = runCommandsAt(body);
      const timer = complete && commands.length > 0 && commands.every((c) => onlyWaits(c.command)) && !body.some((line) => /\buses\s*:/.test(line.text));
      if (timer) continue;
      const checksOutOrTests = body.some((line) => /\buses\s*:\s*actions\/checkout/.test(line.text)) || commands.some((c) => TEST_COMMAND.test(c.command));
      const testJob = TEST_WORKFLOW_FILE.test(file) || !complete || checksOutOrTests;
      if (testJob) problems.push(`added a wait (${shown}) inside a test job (${lines[header]!.text.trim().slice(0, -1)}${file ? ` in ${file}` : ""}); make a delay with needs: on a timer job`);
    }
  }
  return problems;
}

/** Skipped or weakened steps, removed jobs or steps, and a wait inside a test job, in a unified diff. */
export function diffProblems(diff: string): string[] {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  const problems: string[] = [];
  for (const line of added) {
    for (const { pattern, why } of FORBIDDEN_ADDED) if (pattern.test(line)) problems.push(`added ${why}: ${line.trim()}`);
  }
  const jobKey = /^ {2}([A-Za-z0-9_-]+):\s*$/;
  const addedKeys = new Set(added.map((line) => jobKey.exec(line)?.[1]).filter(Boolean));
  for (const line of removed) {
    const key = jobKey.exec(line)?.[1];
    if (key !== undefined && !addedKeys.has(key)) problems.push(`removed job ${key}`);
  }
  const testRun = /\brun\s*:.*\b(test|mocha|jest|vitest)\b/i;
  const addedTestRuns = added.filter((line) => testRun.test(line)).length;
  const removedTestRuns = removed.filter((line) => testRun.test(line));
  if (removedTestRuns.length > addedTestRuns) problems.push(`removed test step: ${removedTestRuns[0]!.trim()}`);
  problems.push(...waitProblems(diff));
  return problems;
}

/** The diff check's verdict, for the Inspector: clean, or every problem in one detail. */
export function checkDiff(diff: string): CheckOutcome {
  const problems = diffProblems(diff);
  return problems.length === 0
    ? { name: "diff-clean", pass: true, detail: "no skipped or weakened steps and no removed jobs" }
    : { name: "diff-clean", pass: false, detail: problems.join("; ") };
}

/** The planted bug must make the changed job fail in its test step; a bug that breaks the build, or a cancelled run, says nothing. */
export function checkPlantedBug(conclusion: string | null, failedInTestStep: boolean, runUrl: string): CheckOutcome {
  if (conclusion === "failure" && failedInTestStep) return { name: "planted-bug-caught", pass: true, detail: `the changed job failed in its test step on the bug (${runUrl})` };
  return {
    name: "planted-bug-caught",
    pass: false,
    detail: conclusion === "success" ? `the changed job passed with a planted bug (${runUrl})` : `no usable result: ${conclusion ?? "unknown"} (${runUrl})`,
  };
}
