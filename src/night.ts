import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Io } from "./check.ts";
import { BudgetExceededError, Experiment, type ExperimentConfig, type ExperimentDeps } from "./experiment.ts";
import { endTime, finalFile, findOpenNight, loadNight, remeasureFile, saveNight, specText, type FinalRecord, type MasterRun, type NightSpec, type NightState, type RemeasureRecord } from "./night-state.ts";
import { writeMorning } from "./report.ts";
import { dateOf, findUnfinished, newId, type DepsFactory } from "./runs.ts";
import { RunDir } from "./store.ts";
import { simulateStage } from "./timekeeper/calculator.ts";
import { judgePipeline, stageDurationMs, type PipelineRun } from "./timekeeper/rules.ts";
import { isTransient } from "./transient.ts";
import type { ExperimentRecord } from "./types.ts";
import { formatDuration, readJson, sleep, writeJsonAtomic } from "./util.ts";
import { runExperiment } from "./workflow.ts";

const MINUTE = 60_000;
/*
 * What one experiment is expected to take, step by step, from the first real night (20-21 December 2026, runs/2026-12-20/log.md).
 * Each constant is the measured time with a margin; the loop adds 20% on top of the whole.
 */
/** The Analyst's pick. Measured 13 to 18 s; assumes up to a minute. */
export const PICK_MS = 1 * MINUTE;
/** Tirion's session for the change, to the pull request. Measured 37 to 47 s; assumes 3 minutes, room for a bigger edit. */
export const CHANGE_MS = 3 * MINUTE;
/** The gate and one fix session. The gate passed 64 to 68 s after the change; a fix is a Tirion session (about a minute) and a second wait. Assumes 4 minutes. */
export const GATE_MS = 4 * MINUTE;
/**
 * One planted-bug attempt, Tirion plus its run. Measured 3 to 6 minutes when the bug is caught and about 10 when the job runs to
 * the end; assumes the 10 (a pipeline change adds a whole-pipeline run on top, see below).
 */
export const PLANT_MS = 10 * MINUTE;
/** What a job round adds to its longest job: waiting for machines and polling. A round of 12 runs took 13.5 to 14 minutes; Oracle's job is about 10.5, so assumes 3 minutes. */
export const QUEUE_MS = 3 * MINUTE;
/** What a whole-pipeline run adds to the calculator's stage time (dispatch, queueing, the summary job). A run took 13.3 minutes against about 12.5 simulated; assumes 1 minute. */
export const PIPELINE_EXTRA_MS = 1 * MINUTE;
export const MARGIN = 1.2;
/** Whole-pipeline runs of master in the end-of-night comparison. */
export const FINAL_RUNS = 3;
export const MAX_RESTARTS = 3;
/**
 * The last part of the night, kept for the end-of-night comparison: an experiment starts only when its estimate fits before these
 * minutes begin. Assumes the comparison's three whole-pipeline runs, one at a time, at 13.3 minutes each as measured (40 minutes), with
 * 5 minutes of slack and no 20% margin: if the comparison overruns, only the end of the night moves a little.
 */
export const FINAL_RESERVE_MS = 45 * MINUTE;
/** How long the loop waits after an error that quick restarts did not cure, before it carries on from the checkpoint. */
export const ERROR_WAIT_MS = 15 * MINUTE;
/** The longest time between two heartbeat lines in the log. */
export const HEARTBEAT_MS = 10 * MINUTE;

/** A whole-pipeline run of the typical table: the calculator's stage time plus a minute. Runs exclusively, so it does not wait for machines. */
const pipelineRunMs = (config: ExperimentConfig): number => simulateStage(config.jobTable()) + PIPELINE_EXTRA_MS;

/**
 * The wall time of one experiment, for a job change and for a pipeline change, whichever is longer, plus 20%.
 *  - A job change: pick, change, gate, TWO timing rounds (round 1 and the confirming round on the other Node version, each the
 *    slowest job plus the queue) and one planted-bug attempt.
 *  - A pipeline change: pick, change, gate, FOUR whole-pipeline runs (master for the Inspector's old side, then three of the
 *    change) and a planted-bug attempt, which is itself a whole-pipeline run plus Tirion's minute.
 */
export function estimateExperimentMs(config: ExperimentConfig): number {
  const jobs = config.jobTable();
  const longest = Math.max(0, ...jobs.map((job) => job.durationMs));
  const before = PICK_MS + CHANGE_MS + GATE_MS;
  const jobChange = before + 2 * (longest + QUEUE_MS) + PLANT_MS;
  const pipelineChange = before + 4 * pipelineRunMs(config) + (pipelineRunMs(config) + MINUTE);
  return Math.ceil(Math.max(jobChange, pipelineChange) * MARGIN);
}

/** Three whole-pipeline runs of master, one after another, plus 20%: what the comparison is expected to take (the loop keeps FINAL_RESERVE_MS for it). */
export function estimateFinalMs(config: ExperimentConfig): number {
  return Math.ceil(FINAL_RUNS * pipelineRunMs(config) * MARGIN);
}

/** One whole-pipeline run of master plus 20%: a re-measurement is started only if this much time is left. */
export function estimateRunMs(config: ExperimentConfig): number {
  return Math.ceil(pipelineRunMs(config) * MARGIN);
}

/** The night cannot go on: the end time came while an error kept coming. The loop stops and says why. */
export class NightStop extends Error {}

/** Work that kept failing until the time it was allowed ran out. */
class GaveUp extends NightStop {}

/** Runs `work`, and again from its checkpoint after an error, until the time `giveUpAt` (the night's end, or the reserve's start). */
export type Guard = <T>(what: string, work: () => Promise<T>) => Promise<T>;

export interface NightOptions {
  runsRoot: string;
  spec: NightSpec;
  now: () => Date;
  io: Io;
  build: DepsFactory;
  sleep?: (ms: number) => Promise<void>;
  /** For the tests: another id scheme, an experiment that tells a kill switch where it is, or other estimates. */
  newId?: (now: Date) => string;
  makeExperiment?: (deps: ExperimentDeps) => Experiment;
  estimateExperiment?: (config: ExperimentConfig) => number;
  /** The time kept for the comparison; default FINAL_RESERVE_MS. */
  estimateFinal?: (config: ExperimentConfig) => number;
  /** The time one re-measuring run needs; default `estimateRunMs`. */
  estimateRun?: (config: ExperimentConfig) => number;
  restartDelayMs?: number;
  /** How long to wait after an error that quick restarts did not cure; default 15 minutes. */
  errorWaitMs?: number;
  /** At most this long between heartbeat lines; default 10 minutes. */
  heartbeatMs?: number;
  /** Blanks secrets out of every line that is logged or printed. */
  redact?: (text: string) => string;
  /** The kill test's moments in the loop itself: `night/loop`, `night/final/start`, … */
  point?: (name: string) => void;
}

export interface NightResult {
  /** 0 when the night ran to its end; 1 when a permanent error stopped it. */
  code: number;
  state: NightState;
  morning: string;
}

const usd = (value: number): string => `$${value.toFixed(2)}`;

/** A folder for a new night: the date, or the date with `-2`, `-3` when an earlier night already used it. */
function nightFolder(runsRoot: string, date: string): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? date : `${date}-${n}`;
    if (!existsSync(join(runsRoot, name, "night.json"))) return name;
  }
}

/**
 * The overnight loop: finish what is unfinished, then run experiments one after another until the time is up or the
 * budget is spent, then compare master with the baseline and write the morning report. Everything it decides is saved in
 * `night.json` and the experiments' own files, so a kill at any moment is followed by the same command, which carries on.
 */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const runsRoot = resolve(options.runsRoot);
  const wait = options.sleep ?? sleep;
  const make = options.makeExperiment ?? ((deps: ExperimentDeps) => new Experiment(deps));
  const idOf = options.newId ?? newId;
  const point = options.point ?? (() => {});

  const open = findOpenNight(runsRoot, options.spec, options.now());
  let state: NightState;
  let dir: string;
  const resumed = open !== null;
  if (open) {
    ({ dir, state } = open);
  } else {
    const start = options.now();
    const date = nightFolder(runsRoot, dateOf(start));
    dir = join(runsRoot, date);
    const ledger = (await options.build({ runDir: new RunDir(dir), runsRoot })).ledger;
    state = { date, spec: specText(options.spec), startedAt: start.toISOString(), endsAt: endTime(options.spec, start).toISOString(), budgetUsd: ledger.limitUsd, experiments: [] };
    saveNight(dir, state);
  }
  // A night stopped by an error is carried on by the same command, with the same end time.
  // The reason the loop stopped is kept when the comparison is done: a restart does not run the loop again, and the report names it.
  const stoppedByError = state.fatal !== undefined;
  delete state.fatal;
  if (stoppedByError || readJson<FinalRecord>(finalFile(dir)) === null) delete state.stopReason;
  const nightDeps = await options.build({ runDir: new RunDir(dir), runsRoot });
  const { log, ledger, config } = nightDeps;
  const endsAt = Date.parse(state.endsAt);
  const say = (step: string, raw: string, link?: string) => {
    const text = options.redact ? options.redact(raw) : raw;
    log.event("night", step, text, link);
    options.io.out(`${step}: ${text}`);
  };
  const spending = () => `Omega ${usd(ledger.totalUsd("omega"))}, Tirion ${usd(ledger.totalUsd("tirion"))}, together ${usd(ledger.totalUsd())} of ${usd(state.budgetUsd)}`;
  const save = () => saveNight(dir, state);
  const remember = (id: string, date: string) => {
    if (!state.experiments.some((e) => e.id === id)) {
      state.experiments.push({ id, date });
      save();
    }
  };

  say(resumed ? "resume" : "start", `night ${state.date}, ends ${state.endsAt}, budget ${usd(state.budgetUsd)}`);

  // The heartbeat: what the crew is doing, the time left and the spending, at least every 10 minutes, also while it waits for
  // runs. It holds no state a restart needs, and it does not keep the process alive once the night is over.
  let activity = "starting";
  const beat = () => {
    try {
      say("heartbeat", `${activity}; ${formatDuration(Math.max(0, endsAt - options.now().getTime()))} left to the end of the night (${state.endsAt}); ${spending()}`);
    } catch {
      // a heartbeat must never bring the night down
    }
  };
  const heartbeat = setInterval(beat, options.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  beat();
  const reserveMs = (): number => (options.estimateFinal ? options.estimateFinal(config) : FINAL_RESERVE_MS);
  let budgetStop = false;

  /**
   * Runs `work` again from its checkpoint after an error, until `giveUpAt`. A transient error (the connection, a 5xx, a rate limit)
   * restarts quickly, three times; anything else, such as a token's 403 or Actions disabled, is logged and waited out for 15
   * minutes, again and again: such a cause can be put right while the night runs.
   */
  const guard = async <T>(what: string, work: () => Promise<T>, giveUpAt: number): Promise<T> => {
    let quick = 0;
    for (;;) {
      try {
        return await work();
      } catch (error) {
        if (error instanceof BudgetExceededError || error instanceof NightStop) throw error;
        const message = (error as Error).message;
        if (options.now().getTime() >= giveUpAt) throw new GaveUp(`${what}: ${message}`);
        const before = activity;
        if (isTransient(error) && quick < MAX_RESTARTS) {
          quick++;
          say("restart", `${what}: ${message}; restart ${quick} of ${MAX_RESTARTS} from its checkpoint`);
          await wait((options.restartDelayMs ?? 30_000) * quick);
        } else {
          const pause = Math.min(options.errorWaitMs ?? ERROR_WAIT_MS, Math.max(0, giveUpAt - options.now().getTime()));
          say("error", `${what}: ${message}; waiting ${Math.round(pause / MINUTE)} minutes, then carrying on from the checkpoint`);
          activity = `waiting after an error in ${what}`;
          await wait(pause);
        }
        activity = before;
      }
    }
  };

  const finishOne = async (deps: ExperimentDeps, id: string, date: string): Promise<ExperimentRecord> => {
    remember(id, date);
    try {
      // An experiment is retried until the time kept for the comparison begins; then it stays unfinished for the next start.
      return await guard(
        id,
        async () => {
          const experiment = make(deps);
          const step = experiment.step.bind(experiment);
          experiment.step = (name, stepId) => {
            activity = `experiment ${stepId}, step ${name}`;
            return step(name, stepId);
          };
          const record = await runExperiment(experiment, deps.runDir, id, () => deps.store.load(id));
          say("experiment", `${id}: ${record.verdict ?? "none"}${record.verdictReason ? ` - ${record.verdictReason}` : ""}`, record.change?.pr.url);
          return record;
        },
        endsAt - reserveMs(),
      );
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        budgetStop = true;
        state.stopReason = "the spending limit is reached";
        return deps.store.load(id);
      }
      if (error instanceof GaveUp) {
        state.stopReason = `${error.message}; the experiment stays unfinished, and the time left is for the comparison`;
        return deps.store.load(id);
      }
      throw error;
    }
  };

  const loopExperiments = async (): Promise<string> => {
    for (;;) {
      point("night/loop");
      if (state.stopReason) return state.stopReason;
      // Also after a restart: the Analyst's "nothing" is not saved anywhere but in the last experiment's record.
      const last = state.experiments[state.experiments.length - 1];
      const lastRecord = last ? readJson<ExperimentRecord>(join(runsRoot, last.date, "experiments", `${last.id}.json`)) : null;
      if (lastRecord && lastRecord.pick === undefined && lastRecord.verdict === "THROWN_OUT") return "the Analyst has no more ideas";
      if (ledger.overBudget()) {
        budgetStop = true;
        return `the spending limit is reached (${spending()})`;
      }
      // An experiment starts only when its estimate fits before the time kept for the comparison begins.
      const left = endsAt - options.now().getTime();
      const needed = (options.estimateExperiment ?? estimateExperimentMs)(config);
      const reserve = reserveMs();
      if (left - reserve < needed) {
        return `not enough time for another experiment: it needs about ${Math.ceil(needed / MINUTE)} minutes, the last ${Math.ceil(reserve / MINUTE)} minutes are kept for the end-of-night comparison, and ${Math.max(0, Math.floor((left - reserve) / MINUTE))} remain before them`;
      }
      activity = "choosing the next experiment";
      let id = idOf(options.now());
      for (let bump = 1; existsSync(nightDeps.runDir.experimentFile(id)); bump++) id = idOf(new Date(options.now().getTime() + bump * 1000));
      nightDeps.store.update(id, () => {}); // the record exists before the first step: a kill leaves something to find
      say("experiment", `starting ${id}`);
      const record = await finishOne(nightDeps, id, state.date);
      if (record.pick === undefined && record.verdict === "THROWN_OUT") return "the Analyst has no more ideas";
    }
  };

  let code = 0;
  try {
    const ended = readJson<FinalRecord>(finalFile(dir)) !== null; // the comparison is done: a restart goes on from there
    const unfinished = ended ? null : findUnfinished(runsRoot);
    if (unfinished) {
      say("unfinished", `finishing ${unfinished.id} (begun on ${unfinished.date}) first`);
      const deps = unfinished.date === state.date ? nightDeps : await options.build({ runDir: new RunDir(join(runsRoot, unfinished.date)), runsRoot });
      await finishOne(deps, unfinished.id, unfinished.date);
    }
    if (!ended) {
      const reason = await loopExperiments();
      state.stopReason ??= reason;
      save();
      say("stop", `no new experiment: ${state.stopReason}; ${spending()}`);
    }

    // When no experiment fits any more, the comparison starts at once, early; it always runs, also when nothing was kept.
    point("night/final/start");
    activity = "end-of-night comparison";
    const final = await endOfNight(nightDeps, dir, state, { now: options.now, guard: (what, work) => guard(what, work, endsAt), activity: (text) => void (activity = text) }, say);
    say("final", final.reason);
    point("night/final/end");

    // Any time left goes to re-measuring master, one whole-pipeline run at a time; not after the spending limit was reached.
    if (!budgetStop && !ledger.overBudget()) {
      const stage = new RegExp(config.stagePattern);
      const need = (options.estimateRun ?? estimateRunMs)(config);
      const record = readJson<RemeasureRecord>(remeasureFile(dir)) ?? { runs: [] };
      for (let n = record.runs.length + 1; ; n++) {
        const label = `night-${state.date}/remeasure-${n}`;
        // A run that was dispatched before a kill is carried on whatever the clock says: it is found again by its label.
        const started = nightDeps.store.runIntents().get(`dispatch:${label}`) !== undefined;
        if (!started && endsAt - options.now().getTime() < need) break;
        point(`night/remeasure/${n}`);
        activity = `re-measuring master: ${label}`;
        const measured = await measureMaster(nightDeps, label, stage, (what, work) => guard(what, work, endsAt));
        record.runs.push(measured.run);
        writeJsonAtomic(remeasureFile(dir), record);
        say("remeasure", `${label}: ${measured.run.usable ? formatDuration(measured.run.stageMs ?? 0) : "no usable result"}`, measured.run.url);
      }
    }
  } catch (error) {
    if (!(error instanceof NightStop)) {
      clearInterval(heartbeat);
      throw error;
    }
    code = 1;
    state.fatal = error.message;
    state.stopReason = "a permanent error";
    save();
    say("stopped", `${error.message}. Run the same command again to carry on from where it stopped; ${spending()}`);
  }

  activity = "writing the morning report";
  state.finishedAt = options.now().toISOString();
  save();
  point("night/report/start");
  const morning = await writeMorning({
    runsRoot,
    dir,
    baselineMs: config.baselineMedianMs(),
    ...(nightDeps.reporter ? { reporter: nightDeps.reporter } : {}),
    ledger,
    overBudget: ledger.overBudget(),
    log: (message) => say("report", message),
  });
  say("report", `${morning.file} written (${morning.source === "model" ? "by the Reporter" : "plain, from the same facts"}); ${spending()}`);
  point("night/report/end");
  if (code === 0) {
    state.done = true;
    save();
  }
  point("night/done");
  clearInterval(heartbeat);
  return { code, state: loadNight(dir) ?? state, morning: morning.file };
}

/** One whole-pipeline run of master, labelled; found again by its label after a restart. Its stage time, when it gave a usable result. */
async function measureMaster(deps: ExperimentDeps, label: string, stage: RegExp, guard: Guard): Promise<{ run: MasterRun; pipeline: PipelineRun | null }> {
  const { config } = deps;
  const result = await guard(label, () => deps.timekeeper.runExclusive({ ref: config.baseRef, only: "all", label, jobs: config.maxJobs }));
  const jobs = result.jobs.filter((job) => stage.test(job.name));
  const ok = !result.noResult && jobs.length > 0;
  return {
    run: { url: result.run.url, id: result.run.id, conclusion: result.run.conclusion, usable: ok, stageMs: ok ? stageDurationMs(jobs) : null },
    pipeline: ok ? { jobs, url: result.run.url } : null,
  };
}

/**
 * Three whole-pipeline runs of master, with everything kept tonight, judged the way a pipeline change is: the stage
 * time against the baseline's, and whether an Oracle or SAP job waited more than 25 seconds. It always runs: when nothing was
 * kept, the three runs only re-measure master against the baseline and no gain is claimed.
 * Runs are found again by their labels after a restart, and the result is saved once.
 */
export async function endOfNight(
  deps: ExperimentDeps,
  dir: string,
  state: NightState,
  options: Pick<NightOptions, "now"> & { guard?: Guard; activity?: (text: string) => void },
  say: (step: string, text: string) => void,
): Promise<FinalRecord> {
  const guard: Guard = options.guard ?? ((_what, work) => work());
  const saved = readJson<FinalRecord>(finalFile(dir));
  if (saved) return saved;
  const { config } = deps;
  const kept = state.experiments.filter((e) => readJson<ExperimentRecord>(join(dir, "..", e.date, "experiments", `${e.id}.json`))?.verdict === "KEPT").map((e) => e.id);
  const beforeMs = config.baselineMedianMs();
  const nothingKept = kept.length === 0;
  say("final", nothingKept ? `nothing was kept tonight: ${FINAL_RUNS} whole-pipeline runs of ${config.baseRef} re-measure it against the baseline` : `${kept.length} kept (${kept.join(", ")}): ${FINAL_RUNS} whole-pipeline runs of ${config.baseRef}`);
  const stage = new RegExp(config.stagePattern);
  const usable: PipelineRun[] = [];
  const runs: FinalRecord["runs"] = [];
  for (let i = 1; i <= FINAL_RUNS; i++) {
    const label = `night-${state.date}/final-${i}`;
    options.activity?.(`end-of-night comparison: ${label}`);
    const measured = await measureMaster(deps, label, stage, guard);
    runs.push(measured.run);
    if (measured.pipeline) usable.push(measured.pipeline);
  }
  let final: FinalRecord;
  if (usable.length === 0) {
    final = { ranAt: options.now().toISOString(), skipped: false, nothingKept, keptIds: kept, beforeMs, afterMs: null, worstWaitMs: null, keep: null, reason: "none of the whole-pipeline runs gave a usable result", runs };
  } else {
    const decision = judgePipeline(usable, beforeMs);
    const failing = runs.filter((run) => run.usable && run.conclusion !== "success").length;
    const counts = `${usable.length} of ${FINAL_RUNS} runs usable, median ${formatDuration(decision.medianMs)} against ${formatDuration(beforeMs)}`;
    final = {
      ranAt: options.now().toISOString(),
      skipped: false,
      nothingKept,
      keptIds: kept,
      beforeMs,
      afterMs: decision.medianMs,
      worstWaitMs: decision.worstWaitMs,
      // With nothing kept there is nothing to keep or throw out: the runs only re-measure master, and no gain is claimed.
      keep: nothingKept ? null : decision.keep && failing === 0,
      reason: nothingKept
        ? `nothing was kept tonight, so these runs only re-measure master against the baseline, and no gain is claimed; ${counts}${failing > 0 ? `; ${failing} of the runs did not end in success` : ""}`
        : `${decision.reason}${failing > 0 ? `; ${failing} of the runs did not end in success` : ""}; ${counts}`,
      runs,
    };
  }
  writeJsonAtomic(finalFile(dir), final);
  return final;
}
