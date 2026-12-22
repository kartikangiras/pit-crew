import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PitchSource } from "../src/experiment.ts";
import { PICK, jobTable, nightBuild } from "../src/fakes/harness.ts";
import { validatePick } from "../src/agents.ts";
import { ERROR_WAIT_MS, FINAL_RESERVE_MS, FINAL_RUNS, HEARTBEAT_MS, MARGIN, PICK_MS, estimateExperimentMs, estimateFinalMs, estimateRunMs, runNight, type NightOptions } from "../src/night.ts";
import { RESUME_WINDOW_MS, endTime, findOpenNight, loadNight, parseClock, saveNight, specText, type FinalRecord } from "../src/night-state.ts";
import type { GitHubPort, Pick } from "../src/types.ts";
import { estimateChange } from "../src/timekeeper/calculator.ts";
import type { RemeasureRecord } from "../src/night-state.ts";
import { readJson, readJsonLines } from "../src/util.ts";
import type { LogEvent } from "../src/store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tmp = (): string => {
  const root = mkdtempSync(join(tmpdir(), "pitcrew-night-"));
  roots.push(root);
  return root;
};

/** GitHub that fails a method the first `times` times with this message (or always). */
function failing(gh: GitHubPort, method: keyof GitHubPort, message: string, state: { left: number }, when: (args: unknown[]) => boolean = () => true): GitHubPort {
  return new Proxy(gh, {
    get: (target, property) => {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (property === method) {
        return async (...args: unknown[]) => {
          if (state.left > 0 && when(args)) {
            state.left--;
            throw new Error(message);
          }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

const at = (hour: number, minute = 0, day = 16) => new Date(2026, 11, day, hour, minute, 0);
const lines = () => {
  const out: string[] = [];
  return { out, io: { out: (line: string) => void out.push(line) } };
};

/**
 * The night with a clock that the test controls. Time moves only when the crew waits (a wait is recorded in `waits`), and by 3 hours
 * for each re-measuring run of master, so that a night has an end although the fake runs take no time.
 */
function setup(build: NightOptions["build"], overrides: Partial<NightOptions> & { start?: Date } = {}, root = tmp()) {
  const said = lines();
  const { start, ...rest } = overrides;
  const clock = { ms: (start ?? at(1)).getTime() };
  const waits: number[] = [];
  const options: NightOptions = {
    runsRoot: join(root, "runs"),
    spec: { hours: 6 },
    now: () => new Date(clock.ms),
    io: said.io,
    build,
    sleep: async (ms) => {
      waits.push(ms);
      clock.ms += ms;
    },
    point: (name) => {
      if (name.startsWith("night/remeasure/")) clock.ms += 3 * 3_600_000;
    },
    restartDelayMs: 0,
    ...rest,
  };
  return { root, said, options, clock, waits, run: (extra: Partial<NightOptions> = {}) => runNight({ ...options, ...extra }) };
}

/** An experiment is expected to take 20 minutes: short nights then have room for one. */
const SHORT = { spec: { hours: 2 }, estimateExperiment: () => 20 * 60_000 } as const;
const ERROR_WAIT = 15 * 60_000;

const dir = (root: string, night = "2026-12-16") => join(root, "runs", night);
const experiments = (root: string, night = "2026-12-16") =>
  readdirSync(join(dir(root, night), "experiments")).filter((f) => f.endsWith(".json") && !f.endsWith(".checkpoint.json"));

describe("when the night ends and how long an experiment takes", () => {
  it("reads HH:MM as a time of day and nothing else", () => {
    expect(parseClock("06:30")).toEqual([6, 30]);
    expect(parseClock("6:05")).toEqual([6, 5]);
    for (const bad of ["", "6", "0630", "24:00", "12:60", "ab:cd", "1:2", "123:00", "12:345", ":30", "1x:30"]) expect(parseClock(bad), bad).toBeNull();
  });
  it("ends after the hours, or at the next HH:MM after now (tomorrow when it has passed)", () => {
    expect(endTime({ hours: 1.5 }, at(22)).getTime()).toBe(at(23, 30).getTime());
    expect(endTime({ until: "06:30" }, at(22)).getTime()).toBe(at(6, 30, 17).getTime());
    expect(endTime({ until: "06:30" }, at(5)).getTime()).toBe(at(6, 30).getTime());
    expect(endTime({ until: "05:00" }, at(5)).getTime()).toBe(at(5, 0, 17).getTime());
    expect(() => endTime({ until: "nope" }, at(1))).toThrow(/not a time of day/);
    expect(() => endTime({}, at(1))).toThrow(/not a time of day/);
    expect(specText({ hours: 8 })).toBe("hours:8");
    expect(specText({ until: "06:30" })).toBe("until:06:30");
  });
  it("estimates an experiment from the calculator's stage, the gate and the timing rounds, plus 20%", () => {
    const config = { jobTable: () => [{ name: "tests-linux (22) / oracle", durationMs: 600_000 }] } as never;
    // One 10-minute job: the stage takes 10 minutes, a whole-pipeline run 11 (PIPELINE_EXTRA_MS is 1).
    // Job change: pick 1 + change 3 + gate 4, two rounds of (10 + 3 queue), one planted bug 10 = 44.
    // Pipeline change: 8 + four whole-pipeline runs of 11 (master, then three) + a planted bug's run of 11 and a minute of Tirion = 64.
    expect(estimateExperimentMs(config)).toBe(Math.ceil(64 * 60_000 * MARGIN));
    expect(estimateFinalMs(config)).toBe(Math.ceil(FINAL_RUNS * 11 * 60_000 * MARGIN));
    expect(PICK_MS).toBe(60_000);
    // The last 45 minutes are kept for the comparison: three whole-pipeline runs of 13.3 minutes measured (40 minutes) and slack.
    expect(FINAL_RESERVE_MS).toBe(45 * 60_000);
    expect(FINAL_RUNS * 13.3 * 60_000).toBeLessThan(FINAL_RESERVE_MS);
    expect(ERROR_WAIT_MS).toBe(15 * 60_000);
    expect(HEARTBEAT_MS).toBe(10 * 60_000);
    // A re-measuring run starts only if one whole-pipeline run plus 20% fits before the end: 10 minutes of stage + 1, + 20%.
    expect(estimateRunMs(config)).toBe(Math.ceil(11 * 60_000 * MARGIN));
    const real = { jobTable } as never;
    expect(estimateExperimentMs(real)).toBeGreaterThan(estimateFinalMs(real));
  });
  it("finds an open night with the same spec, and not a done one, another spec or one long over", () => {
    const root = tmp();
    const runsRoot = join(root, "runs");
    const state = (date: string, extra: object = {}) => ({ date, spec: "hours:8", startedAt: at(1).toISOString(), endsAt: at(9).toISOString(), budgetUsd: 15, experiments: [], ...extra });
    saveNight(join(runsRoot, "a"), state("a", { done: true }));
    saveNight(join(runsRoot, "b"), state("b", { spec: "hours:4" }));
    saveNight(join(runsRoot, "c"), state("c", { startedAt: at(0).toISOString(), endsAt: new Date(at(9).getTime() - 2 * RESUME_WINDOW_MS).toISOString() }));
    expect(findOpenNight(runsRoot, { hours: 8 }, at(9))).toBeNull();
    expect(findOpenNight(join(root, "nothing"), { hours: 8 }, at(9))).toBeNull();
    saveNight(join(runsRoot, "d"), state("d"));
    saveNight(join(runsRoot, "e"), state("e", { startedAt: at(2).toISOString() }));
    expect(findOpenNight(runsRoot, { hours: 8 }, at(9))?.state.date).toBe("e");
    expect(loadNight(join(runsRoot, "d"))?.date).toBe("d");
  });
});

describe("the overnight loop with the fakes", () => {
  it("runs experiments until the Analyst has no idea, compares master with the baseline and writes the morning report", async () => {
    const root = tmp();
    const s = setup(nightBuild(root), {}, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    expect(result.state.done).toBe(true);
    expect(result.state.stopReason).toBe("the Analyst has no more ideas");
    const ids = experiments(root);
    expect(ids).toHaveLength(2);
    expect(result.state.experiments.map((e) => e.id)).toEqual(["exp-20261216-010000", "exp-20261216-010001"]); // same second: the id moves on
    const first = readJson<{ verdict: string; merged: boolean }>(join(dir(root), "experiments", "exp-20261216-010000.json"))!;
    expect(first).toMatchObject({ verdict: "KEPT", merged: true });
    // The end of the night: three whole-pipeline runs of master, then the time left goes to re-measuring master, one run at a time.
    const final = readJson<FinalRecord>(join(dir(root), "final.json"))!;
    expect(final).toMatchObject({ skipped: false, keep: true, beforeMs: 747_000, afterMs: 624_000, worstWaitMs: 1000, keptIds: ["exp-20261216-010000"] });
    expect(final.runs).toHaveLength(3);
    const labels = (readJson<{ dispatches: { label: string; ref: string }[] }>(join(root, "github.json"))!).dispatches.filter((d) => d.label.startsWith("night-"));
    expect(labels.slice(0, 3)).toEqual([1, 2, 3].map((i) => ({ label: `night-2026-12-16/final-${i}`, only: "all", ref: "master" })));
    expect(labels.slice(3).map((d) => d.label)).toEqual(["night-2026-12-16/remeasure-1", "night-2026-12-16/remeasure-2"]);
    expect(readJson<RemeasureRecord>(join(dir(root), "remeasure.json"))!.runs.map((r) => r.usable)).toEqual([true, true]);
    // The morning report: headline, experiment with links, spending.
    const morning = readFileSync(join(dir(root), "morning.md"), "utf8");
    expect(morning).toContain("Stage time: 12m27s before, 10m24s after.");
    expect(morning).toContain("exp-20261216-010000: KEPT");
    expect(morning).toContain("https://github.example/kartikangiras/typeorm/pull/1");
    expect(morning).toContain("## Needs you (YOUR CALL)");
    expect(morning).toContain("## Spending");
    // The night's own facts, all from the records: when it began and ended, the re-measuring runs, the heartbeats.
    expect(morning).toMatch(/The night began at 2026-12-1\dT\d\d:\d\d:00\.000Z and ended at 2026-12-1\dT\d\d:\d\d:00\.000Z, so it ran 360m00s \(end time 2026-12-1\dT\d\d:\d\d:00\.000Z\)\./);
    expect(morning).toContain("Re-measuring master with the time left: 2 more whole-pipeline run(s), 2 usable, median 10m24s against the baseline 12m27s.");
    expect(morning).toMatch(/Heartbeat lines in the log: [1-9]\d*\./);
    // Every line of log.md has a timestamp; log.jsonl has the same events.
    const md = readFileSync(join(dir(root), "log.md"), "utf8").trim().split("\n");
    for (const line of md) expect(line, line).toMatch(/^- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \*\*/);
    const events = readJsonLines<LogEvent>(join(dir(root), "log.jsonl"));
    expect(events).toHaveLength(md.length);
    expect(events.filter((e) => e.experiment === "night").map((e) => e.step)).toEqual(expect.arrayContaining(["start", "heartbeat", "stop", "final", "remeasure", "report"]));
    expect(s.said.out.join("\n")).toContain("no new experiment: the Analyst has no more ideas");
  });

  it("does not end the night on a permanent error: it logs it, waits 15 minutes and carries on from the checkpoint", async () => {
    const root = tmp();
    const state = { left: 2 };
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "POST /pulls answered 403: Resource not accessible by personal access token", state) }) }), {}, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    expect(result.state.fatal).toBeUndefined();
    expect(result.state.done).toBe(true);
    expect(s.waits.filter((ms) => ms === ERROR_WAIT)).toHaveLength(2);
    const text = s.said.out.join("\n");
    expect(text).toContain("error: exp-20261216-010000: POST /pulls answered 403: Resource not accessible by personal access token; waiting 15 minutes, then carrying on from the checkpoint");
    expect(text).not.toContain("Run the same command again");
    expect(readJson<{ verdict: string }>(join(dir(root), "experiments", "exp-20261216-010000.json"))?.verdict).toBe("KEPT");
    const events = readJson<{ events: string[] }>(join(root, "github.json"))!.events;
    expect(events.filter((e) => e === "create-pr:pit-crew/exp-20261216-010000")).toHaveLength(1);
    // The error lines are in the log, for the morning.
    expect(readFileSync(join(dir(root), "log.md"), "utf8")).toContain("**night** error: exp-20261216-010000");
  });

  it("keeps retrying a permanent error until the time kept for the comparison begins, then leaves the experiment unfinished, compares master and re-measures it", async () => {
    const root = tmp();
    const state = { left: 1000 };
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "POST /pulls answered 403: Resource not accessible by personal access token", state) }) }), SHORT, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    // 2 hours, the last 45 minutes kept: five waits of 15 minutes, and the sixth error finds the reserve begun.
    expect(s.waits.filter((ms) => ms === ERROR_WAIT)).toHaveLength(5);
    expect(state.left).toBe(1000 - 6);
    expect(result.state.stopReason).toMatch(/^exp-20261216-010000: POST \/pulls answered 403.*; the experiment stays unfinished, and the time left is for the comparison$/);
    expect(readJson<{ verdict?: string }>(join(dir(root), "experiments", "exp-20261216-010000.json"))?.verdict).toBeUndefined();
    // Nothing was kept: the comparison is a re-measurement of master, and says so without claiming a gain.
    const final = readJson<FinalRecord>(join(dir(root), "final.json"))!;
    expect(final).toMatchObject({ nothingKept: true, keep: null, keptIds: [] });
    expect(final.reason).toContain("nothing was kept tonight, so these runs only re-measure master against the baseline, and no gain is claimed");
    expect(final.runs).toHaveLength(3);
    const morning = readFileSync(join(dir(root), "morning.md"), "utf8");
    expect(morning).toMatch(/^# Morning report 2026-12-16\n\nNothing was kept tonight; master was re-measured at \d+m\d\ds against the baseline 12m27s, which is not a gain\./);
    expect(morning).not.toContain("End-of-night comparison:"); // nothing in it needs the person
    expect(readJson<RemeasureRecord>(join(dir(root), "remeasure.json"))!.runs).toHaveLength(1);
  });

  it("waits out a permanent error in the comparison until the night's end, then stops with the message; the same command carries on with the same end time", async () => {
    const root = tmp();
    const state = { left: 1000 };
    // Only the comparison's runs are refused; a refused dispatch is found again after 100 ms, as the Timekeeper does after a kill.
    const refuse = (args: unknown[]) => (args[0] as { label: string }).label.startsWith("night-");
    const s = setup(nightBuild(root, { visibleWithinMs: 100, instrument: (ports) => ({ gh: failing(ports.gh, "dispatch", "POST /dispatches answered 403: Resource not accessible by personal access token", state, refuse) }) }), SHORT, root);
    const stopped = await s.run();
    expect(stopped.code).toBe(1);
    expect(stopped.state.fatal).toMatch(/^night-2026-12-16\/final-1: POST \/dispatches answered 403/);
    expect(stopped.state.done).toBeUndefined();
    // The experiment went through; the comparison waited, 15 minutes at a time, until the end of the night.
    expect(s.waits.filter((ms) => ms === ERROR_WAIT)).toHaveLength(8);
    expect(s.said.out.join("\n")).toContain("Run the same command again");
    expect(s.clock.ms).toBe(at(3).getTime());
    const plain = readFileSync(join(dir(root), "morning.md"), "utf8");
    expect(plain).toContain("The night did not reach its end-of-night comparison");
    expect(plain).toContain("The night stopped on an error that a repeat would not cure");
    // The permission is fixed. The same command carries on with the end time it had.
    state.left = 0;
    s.clock.ms = at(2).getTime();
    const endsAt = stopped.state.endsAt;
    const again = await s.run();
    expect(again.code).toBe(0);
    expect(again.state.endsAt).toBe(endsAt);
    expect(again.state.startedAt).toBe(stopped.state.startedAt);
    expect(again.state.fatal).toBeUndefined();
    expect(again.state.done).toBe(true);
    expect(readdirSync(join(root, "runs"))).toEqual(["2026-12-16"]);
    const events = readJson<{ events: string[] }>(join(root, "github.json"))!.events;
    expect(events.filter((e) => e === "create-pr:pit-crew/exp-20261216-010000")).toHaveLength(1);
    // Done: the same command now starts a new night in a folder of its own.
    s.clock.ms = at(23).getTime();
    const next = await s.run();
    expect(next.state.date).toBe("2026-12-16-2");
    expect(existsSync(join(root, "runs", "2026-12-16-2", "night.json"))).toBe(true);
  });

  it("restarts a workflow that ended in a transient error from its checkpoint, without repeating anything", async () => {
    const root = tmp();
    const state = { left: 2 };
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "POST /pulls got no usable answer: status 502", state) }) }), {}, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    const text = s.said.out.join("\n");
    expect(text).toContain("restart 1 of 3 from its checkpoint");
    expect(text).toContain("restart 2 of 3 from its checkpoint");
    expect(text).not.toContain("restart 3 of 3");
    const events = readJson<{ events: string[] }>(join(root, "github.json"))!.events;
    expect(events.filter((e) => e.startsWith("create-pr:"))).toHaveLength(1);
    expect(events.filter((e) => e.startsWith("dispatch:exp-20261216-010000/time-1/")).length).toBe(12);
    const sessions = readJsonLines<{ type: string; sessionId: string }>(join(root, "tirion-state", "sessions.jsonl"));
    expect(sessions.filter((e) => e.type === "start").map((e) => e.sessionId)).toEqual(["exp-20261216-010000-change", "exp-20261216-010000-plant"]);
  });

  it("restarts a transient error three times quickly, then waits it out 15 minutes at a time like any other", async () => {
    const root = tmp();
    const state = { left: 1000 };
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "connect ECONNRESET 140.82.112.5:443", state) }) }), { ...SHORT, restartDelayMs: 10 }, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    expect(s.waits.slice(0, 5)).toEqual([10, 20, 30, ERROR_WAIT, ERROR_WAIT]); // three quick restarts, then the long waits
    expect(result.state.stopReason).toMatch(/ECONNRESET.*the experiment stays unfinished/);
    expect(s.said.out.join("\n")).toContain("restart 3 of 3 from its checkpoint");
    expect(s.said.out.join("\n")).not.toContain("restart 4 of 3");
  });

  it("starts an experiment only when its estimate fits before the last 45 minutes, which are kept for the comparison", async () => {
    const root = tmp();
    const s = setup(nightBuild(root), { spec: { hours: 1 } }, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    expect(result.state.stopReason).toMatch(/^not enough time for another experiment: it needs about \d+ minutes, the last 45 minutes are kept for the end-of-night comparison, and 15 remain before them$/);
    expect(experiments(root)).toEqual([]);
    // No experiment fits: the comparison starts at once, early, and re-measures master since nothing was kept.
    const labels = (readJson<{ dispatches: { label: string }[] }>(join(root, "github.json"))!).dispatches.map((d) => d.label);
    expect(labels.slice(0, 3)).toEqual([1, 2, 3].map((i) => `night-2026-12-16/final-${i}`));
    expect(readJson<FinalRecord>(join(dir(root), "final.json"))).toMatchObject({ nothingKept: true, keep: null, keptIds: [] });
    expect(readFileSync(join(dir(root), "morning.md"), "utf8")).toContain("Nothing was kept tonight; master was re-measured at");
    // An experiment that needs 15 minutes fits the 15 minutes before the last 45 of an hour; one of 20 minutes fits a night of 2 hours.
    expect((await setup(nightBuild(root), { spec: { hours: 1 }, estimateExperiment: () => 15 * 60_000, start: at(2) }, root).run()).state.experiments).toHaveLength(2);
    const fits = setup(nightBuild(tmp()), { spec: { hours: 2 }, estimateExperiment: () => 20 * 60_000, estimateFinal: () => 20 * 60_000 });
    expect((await fits.run()).state.experiments).toHaveLength(2);
  });

  it("does not start a re-measuring run that cannot finish before the end, and keeps the one it dispatched", async () => {
    const root = tmp();
    const none = setup(nightBuild(root), { ...SHORT, estimateRun: () => 7 * 3_600_000 }, root);
    await none.run();
    expect(existsSync(join(dir(root), "remeasure.json"))).toBe(false);
    expect((readJson<{ dispatches: { label: string }[] }>(join(root, "github.json"))!).dispatches.filter((d) => d.label.includes("/remeasure-"))).toEqual([]);
    const again = setup(nightBuild(tmp()), SHORT);
    await again.run();
    expect(readJson<RemeasureRecord>(join(dir(again.root), "remeasure.json"))!.runs).toHaveLength(1); // the 3 hours of clock after it end the night
  });

  it("runs the comparison first, early, when the Analyst has no idea: nothing was kept, so master is only re-measured", async () => {
    const root = tmp();
    const s = setup(nightBuild(root, { analyst: { costUsd: 0, pick: async () => null } }), {}, root);
    const result = await s.run();
    expect(result.state.stopReason).toBe("the Analyst has no more ideas");
    expect(readJson<FinalRecord>(join(dir(root), "final.json"))).toMatchObject({ nothingKept: true, keep: null });
    const morning = readFileSync(join(dir(root), "morning.md"), "utf8");
    expect(morning).toContain("Nothing was kept tonight; master was re-measured at");
    expect(morning).toContain("which is not a gain.");
    expect(morning).toContain("Re-measuring master with the time left: 2 more whole-pipeline run(s)");
    expect(morning).toContain("Nothing needs you.");
  });

  it("writes a heartbeat at least every heartbeat interval, says what it is doing, and stops when the night is over", async () => {
    const root = tmp();
    const s = setup(nightBuild(root), { heartbeatMs: 5 }, root);
    const result = await s.run();
    const log = join(dir(root), "log.jsonl");
    const beats = readJsonLines<LogEvent>(log).filter((e) => e.experiment === "night" && e.step === "heartbeat");
    expect(beats.length).toBeGreaterThan(3);
    expect(beats[0]!.result).toMatch(/^starting; 360m00s left to the end of the night \(2026-12-1\dT[\d:.]+Z\); Omega \$0\.00, Tirion \$0\.00, together \$0\.00 of \$15\.00$/);
    const said = beats.map((e) => e.result).join("\n");
    expect(said).toMatch(/experiment exp-20261216-010000, step (pick|change|gate|time|inspect|confirm|merge|record); .* left to the end of the night/);
    expect(said).toMatch(/end-of-night comparison|re-measuring master: night-2026-12-16\/remeasure-1/);
    expect(said).toMatch(/together \$0\.1\d of \$15\.00/); // the spending so far
    expect(readFileSync(join(dir(root), "log.md"), "utf8")).toContain("**night** heartbeat: ");
    // The count in the report is the count in the log; no line is written after the night.
    const counted = Number(/Heartbeat lines in the log: (\d+)\./.exec(readFileSync(join(dir(root), "morning.md"), "utf8"))![1]);
    expect(counted).toBeGreaterThan(0);
    expect(counted).toBeLessThanOrEqual(beats.length);
    const size = readFileSync(log, "utf8").length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(readFileSync(log, "utf8").length).toBe(size);
    expect(result.code).toBe(0);
  });

  it("stops starting work when the spending limit is reached, finishes the experiment in flight and logs the totals", async () => {
    const root = tmp();
    const always: PitchSource = {
      costUsd: 0,
      pick: async (context) => {
        const pick = validatePick(structuredClone(PICK) as Pick);
        const estimate = estimateChange(context.jobs, pick.modification);
        return { pick, estimateMs: estimate.estimateMs, baselineMs: estimate.baselineMs };
      },
    };
    const s = setup(nightBuild(root, { analyst: always, budgetUsd: 0.1 }), {}, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    expect(experiments(root)).toHaveLength(1); // the change and the planted bug cost $0.144 together
    expect(result.state.stopReason).toMatch(/^the spending limit is reached \(Omega \$0\.0\d, Tirion \$0\.14, together \$0\.14 of \$0\.10\)$/);
    const log = readFileSync(join(dir(root), "log.md"), "utf8");
    expect(log).toMatch(/together \$0\.14 of \$0\.10/);
    expect(log).toContain("the spending limit is reached; writing the plain report without a model call");
    expect(result.state.budgetUsd).toBe(0.1);
    // The spending limit ends the night after the comparison: no new experiment and no re-measuring runs.
    expect(readJson<FinalRecord>(join(dir(root), "final.json"))).toMatchObject({ keptIds: ["exp-20261216-010000"] });
    const labels = (readJson<{ dispatches: { label: string }[] }>(join(root, "github.json"))!).dispatches.map((d) => d.label);
    expect(labels.filter((l) => l.startsWith("night-2026-12-16/final-"))).toHaveLength(3);
    expect(labels.filter((l) => l.includes("/remeasure-"))).toEqual([]);
    expect(existsSync(join(dir(root), "remeasure.json"))).toBe(false);
    expect(result.state.done).toBe(true);
  });

  it("finishes the unfinished experiment of an earlier night first, in the folder where it began", async () => {
    const root = tmp();
    const state = { left: 100 };
    const broken = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "answered 403: no", state) }) }), SHORT, root);
    expect((await broken.run()).state.stopReason).toMatch(/the experiment stays unfinished/); // it was left unfinished at the end
    state.left = 0;
    // The next evening, another spec: a new night, which still finishes last night's experiment first.
    const next = setup(nightBuild(root), { spec: { hours: 5 }, start: at(23, 0, 17) }, root);
    const result = await next.run();
    expect(result.state.date).toBe("2026-12-17");
    expect(result.state.experiments[0]).toEqual({ id: "exp-20261216-010000", date: "2026-12-16" });
    expect(next.said.out.join("\n")).toContain("finishing exp-20261216-010000 (begun on 2026-12-16) first");
    expect(readJson<{ verdict: string }>(join(dir(root), "experiments", "exp-20261216-010000.json"))?.verdict).toBe("KEPT");
    expect(existsSync(join(dir(root, "2026-12-17"), "experiments", "exp-20261216-010000.json"))).toBe(false);
    expect(readJson<FinalRecord>(join(dir(root, "2026-12-17"), "final.json"))).toMatchObject({ skipped: false, keptIds: ["exp-20261216-010000"] });
  });

  it("writes the plain report when the Reporter's model call fails", async () => {
    const root = tmp();
    const s = setup(nightBuild(root, { reporter: { costUsd: 0, write: async () => Promise.reject(new Error("connect ECONNRESET")) } }), {}, root);
    expect((await s.run()).code).toBe(0);
    expect(readFileSync(join(dir(root), "log.md"), "utf8")).toContain("the Reporter's model call failed (connect ECONNRESET); writing the plain report");
    expect(readFileSync(join(dir(root), "morning.md"), "utf8")).toContain("Stage time: 12m27s before, 10m24s after.");
  });

  it("redacts what it logs and prints", async () => {
    const root = tmp();
    const state = { left: 1 };
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "answered 403: token ghp_SECRET0123 has no rights", state) }) }), { redact: (text) => text.split("ghp_SECRET0123").join("[redacted]") }, root);
    await s.run();
    expect(s.said.out.join("\n")).toContain("[redacted] has no rights");
    expect(s.said.out.join("\n")).not.toContain("ghp_SECRET0123");
    expect(readFileSync(join(dir(root), "log.md"), "utf8")).not.toContain("ghp_SECRET0123");
  });
});
