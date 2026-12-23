import { join } from "node:path";
import type { ReportSource } from "./agents.ts";
import { existsSync, readFileSync } from "node:fs";
import { loadNight, remeasureFile, type FinalRecord, type MasterRun, type NightState, type RemeasureRecord } from "./night-state.ts";
import { CostLedger, RunDir } from "./store.ts";
import type { CheckOutcome, ExperimentRecord } from "./types.ts";
import { formatDuration, median, readJson, writeTextAtomic } from "./util.ts";

export interface ExperimentFacts {
  id: string;
  date: string;
  idea: string | null;
  verdict: string;
  reason: string;
  /** What the calculator said before the runs, as text; null when no idea was picked. */
  estimate: string | null;
  pullRequest: string | null;
  runs: string[];
  checks: CheckOutcome[];
}

export interface NightFacts {
  date: string;
  startedAt: string;
  endsAt: string;
  /** When the night's work ended, and how long the night ran; null when it did not get that far. */
  finishedAt: string | null;
  ranMs: number | null;
  /** Heartbeat lines in the night's log. */
  heartbeats: number;
  /** The runs that re-measured master with the time left after the comparison, and their median. */
  remeasure: { runs: MasterRun[]; medianMs: number | null };
  stopReason: string | null;
  fatal: string | null;
  baselineMs: number;
  final: FinalRecord | null;
  experiments: ExperimentFacts[];
  spend: { omegaUsd: number; tirionUsd: number; totalUsd: number; budgetUsd: number };
}

const usd = (value: number): string => `$${value.toFixed(2)}`;
const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`;

/** The heartbeat lines of the night's log. A line torn by a kill is not counted. */
function countHeartbeats(dir: string): number {
  const file = join(dir, "log.jsonl");
  if (!existsSync(file)) return 0;
  let count = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const event = JSON.parse(line) as { experiment?: string; step?: string };
      if (event.experiment === "night" && event.step === "heartbeat") count++;
    } catch {
      // an empty or torn line
    }
  }
  return count;
}

/** Everything the report says comes from here: the night's saved files and the experiments' saved records. Nothing from memory. */
export function gatherFacts(runsRoot: string, dir: string, state: NightState, baselineMs: number): NightFacts {
  const experiments: ExperimentFacts[] = [];
  for (const { id, date } of state.experiments) {
    const record = readJson<ExperimentRecord>(join(runsRoot, date, "experiments", `${id}.json`));
    if (record === null) continue;
    experiments.push({
      id,
      date,
      idea: record.pick?.pick.idea ?? null,
      verdict: record.verdict ?? "none",
      reason: record.verdictReason ?? "",
      estimate: record.pick ? `calculator ${seconds(record.pick.baselineMs)} to ${seconds(record.pick.estimateMs)}` : null,
      pullRequest: record.change?.pr.url ?? null,
      runs: record.rounds.flatMap((round) => round.runUrls),
      checks: record.inspection?.checks ?? [],
    });
  }
  const ledger = new CostLedger(new RunDir(dir), state.budgetUsd);
  const remeasured = readJson<RemeasureRecord>(remeasureFile(dir))?.runs ?? [];
  const times = remeasured.flatMap((run) => (run.usable && run.stageMs !== null ? [run.stageMs] : []));
  return {
    date: state.date,
    startedAt: state.startedAt,
    endsAt: state.endsAt,
    finishedAt: state.finishedAt ?? null,
    ranMs: state.finishedAt ? Date.parse(state.finishedAt) - Date.parse(state.startedAt) : null,
    heartbeats: countHeartbeats(dir),
    remeasure: { runs: remeasured, medianMs: times.length > 0 ? median(times) : null },
    stopReason: state.stopReason ?? null,
    fatal: state.fatal ?? null,
    baselineMs,
    final: readJson<FinalRecord>(join(dir, "final.json")),
    experiments,
    spend: { omegaUsd: ledger.totalUsd("omega"), tirionUsd: ledger.totalUsd("tirion"), totalUsd: ledger.totalUsd(), budgetUsd: state.budgetUsd },
  };
}

/** The one line at the top: the stage time before and after, or why there is no new number. */
export function headline(facts: NightFacts): string {
  const before = formatDuration(facts.baselineMs);
  const final = facts.final;
  if (final === null) return `The night did not reach its end-of-night comparison; the stage time stays at ${before}, the baseline.`;
  if (final.skipped) return `Nothing was kept tonight, so the stage time stays at ${before}, the baseline; the end-of-night runs were skipped.`;
  if (final.nothingKept) {
    return final.afterMs === null
      ? `Nothing was kept tonight; no re-measurement of master gave a usable time (${final.reason}).`
      : `Nothing was kept tonight; master was re-measured at ${formatDuration(final.afterMs)} against the baseline ${before}, which is not a gain.`;
  }
  if (final.afterMs === null) return `Stage time: ${before} before; no end-of-night run gave a usable time (${final.reason}).`;
  return `Stage time: ${before} before, ${formatDuration(final.afterMs)} after.`;
}

/** A report from the facts alone, in code. Also what the Reporter's text is checked against. */
export function plainReport(facts: NightFacts): string {
  const out: string[] = [`# Morning report ${facts.date}`, "", headline(facts), ""];
  out.push(`Started ${facts.startedAt}; limit ${facts.endsAt}. ${facts.stopReason ? `Stopped because: ${facts.stopReason}.` : ""}`.trim());
  out.push(
    facts.ranMs === null
      ? `The night's end was not recorded (start ${facts.startedAt}, end time ${facts.endsAt}).`
      : `The night began at ${facts.startedAt} and ended at ${facts.finishedAt}, so it ran ${formatDuration(facts.ranMs)} (end time ${facts.endsAt}).`,
    `Heartbeat lines in the log: ${facts.heartbeats}.`,
    "",
  );
  const final = facts.final;
  if (final && !final.skipped) {
    out.push(`End of night: ${final.reason}.`);
    if (final.worstWaitMs !== null) out.push(`Longest wait of an Oracle or SAP job: ${seconds(final.worstWaitMs)} (limit 25s).`);
    for (const run of final.runs) out.push(`- ${run.url} ${run.conclusion ?? "no conclusion"}${run.usable ? "" : " (no usable result)"}`);
    out.push("");
  }
  if (facts.remeasure.runs.length > 0) {
    const m = facts.remeasure;
    out.push(`Re-measuring master with the time left: ${m.runs.length} more whole-pipeline run(s), ${m.runs.filter((run) => run.usable).length} usable${m.medianMs === null ? "" : `, median ${formatDuration(m.medianMs)} against the baseline ${formatDuration(facts.baselineMs)}`}.`);
    for (const run of m.runs) out.push(`- ${run.url} ${run.conclusion ?? "no conclusion"}${run.usable ? "" : " (no usable result)"}`);
    out.push("");
  }
  out.push("## Experiments", "");
  if (facts.experiments.length === 0) out.push("No experiment ran.", "");
  for (const e of facts.experiments) {
    out.push(`### ${e.id}: ${e.verdict}`, "");
    out.push(`- Idea: ${e.idea ?? "none picked"}${e.estimate ? ` (${e.estimate})` : ""}`);
    out.push(`- Verdict: ${e.verdict}${e.reason ? `: ${e.reason}` : ""}`);
    if (e.pullRequest) out.push(`- Pull request: ${e.pullRequest}`);
    for (const url of e.runs) out.push(`- Run: ${url}`);
    for (const check of e.checks) out.push(`- Inspector check ${check.name}: ${check.pass ? "passed" : "FAILED"}: ${check.detail}`);
    out.push("");
  }
  out.push("## Needs you (YOUR CALL)", "");
  const calls = facts.experiments.filter((e) => e.verdict === "YOUR_CALL" || e.verdict === "BLOCKED");
  for (const e of calls) out.push(`- ${e.id}${e.pullRequest ? ` (${e.pullRequest})` : ""}: ${e.verdict}: ${e.reason}`);
  if (facts.fatal) out.push(`- The night stopped on an error that a repeat would not cure: ${facts.fatal}`);
  const comparisonNeedsYou = final !== null && !final.skipped && final.nothingKept !== true && final.keep !== true;
  if (comparisonNeedsYou) out.push(`- End-of-night comparison: ${final.reason}`);
  if (calls.length === 0 && !facts.fatal && !comparisonNeedsYou) out.push("Nothing needs you.");
  out.push("", "## Thrown out and why", "");
  const thrown = facts.experiments.filter((e) => e.verdict === "THROWN_OUT");
  for (const e of thrown) out.push(`- ${e.id}${e.idea ? ` (${e.idea})` : ""}: ${e.reason}`);
  if (thrown.length === 0) out.push("Nothing was thrown out.");
  out.push("", "## Spending", "");
  const s = facts.spend;
  out.push(`- Omega ${usd(s.omegaUsd)}, Tirion ${usd(s.tirionUsd)}, together ${usd(s.totalUsd)} of the ${usd(s.budgetUsd)} limit (before this report was written).`, "");
  return out.join("\n");
}

/** The facts as the Reporter reads them, and the only numbers its report may hold. */
export function factsText(facts: NightFacts): string {
  return plainReport(facts);
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** Every number in a text: digits, with one decimal part at most. Scanned by hand, so it cannot backtrack. */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isDigit(text[i])) {
      i++;
      continue;
    }
    let j = i + 1;
    while (isDigit(text[j])) j++;
    if (text[j] === "." && isDigit(text[j + 1])) {
      j++;
      while (isDigit(text[j])) j++;
    }
    out.push(text.slice(i, j));
    i = j;
  }
  return out;
}

/** What is wrong with a report: a number that is in no record, or an experiment, link or headline that is missing. */
export function reportProblems(report: string, facts: NightFacts): string[] {
  const known = new Set(numbersIn(factsText(facts)));
  const problems: string[] = [];
  const unknown = [...new Set(numbersIn(report).filter((n) => !known.has(n)))];
  if (unknown.length > 0) problems.push(`these numbers are in no record: ${unknown.join(", ")}`);
  if (!report.includes(headline(facts))) problems.push(`the headline is missing; it must read exactly: ${headline(facts)}`);
  for (const e of facts.experiments) {
    if (!report.includes(e.id)) problems.push(`experiment ${e.id} is missing`);
    for (const url of [e.pullRequest, ...e.runs]) if (url && !report.includes(url)) problems.push(`the link ${url} of ${e.id} is missing`);
  }
  return problems;
}

export interface MorningOptions {
  runsRoot: string;
  dir: string;
  baselineMs: number;
  reporter?: ReportSource;
  ledger: CostLedger;
  /** The spending limit is reached: no model call is started. */
  overBudget: boolean;
  log: (message: string) => void;
}

/**
 * Writes `morning.md`. The Reporter writes it up from the facts; if its model call fails, or what it wrote holds a number
 * that is in no record or leaves out an experiment or link, the plain report from the same facts is written instead.
 */
export async function writeMorning(options: MorningOptions): Promise<{ source: "model" | "plain"; file: string }> {
  const state = loadNight(options.dir);
  if (state === null) throw new Error(`no night in ${options.dir}`);
  const facts = gatherFacts(options.runsRoot, options.dir, state, options.baselineMs);
  const file = join(options.dir, "morning.md");
  let text: string | null = null;
  if (options.reporter && !options.overBudget) {
    const before = options.reporter.costUsd;
    let problem: string | undefined;
    let refused: string | null = null;
    for (let attempt = 1; attempt <= 2 && text === null; attempt++) {
      try {
        const written = await options.reporter.write(factsText(facts), problem);
        const problems = reportProblems(written, facts);
        if (problems.length === 0) text = written;
        else {
          // A cut answer is refused by the same check as before; the note only says why it is incomplete.
          const cut = options.reporter.cutNote;
          problem = [...(cut ? [cut] : []), ...problems].join("; ");
          refused = written;
        }
      } catch (error) {
        options.log(`the Reporter's model call failed (${(error as Error).message}); writing the plain report`);
        break;
      }
    }
    if (text === null && problem !== undefined) {
      options.log(`the Reporter's report was refused (${problem}); writing the plain report`);
      // Keep what it wrote (the last try) beside the report, with the reasons, so a person can see why it was refused.
      if (refused !== null) writeTextAtomic(join(options.dir, "morning.refused.md"), `Refused because: ${problem}\n\n---\n\n${refused.trimEnd()}\n`);
    }
    options.ledger.record("night/reporter", options.reporter.costUsd - before, "omega");
  } else if (options.reporter) {
    options.log("the spending limit is reached; writing the plain report without a model call");
  }
  const source = text === null ? "plain" : "model";
  writeTextAtomic(file, `${(text ?? plainReport(facts)).trimEnd()}\n`);
  return { source, file };
}
