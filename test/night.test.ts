import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PitchSource } from "../src/experiment.ts";
import { PICK, jobTable, nightBuild } from "../src/fakes/harness.ts";
import { validatePick } from "../src/agents.ts";
import { FINAL_RUNS, MARGIN, PICK_MS, estimateExperimentMs, estimateFinalMs, runNight, type NightOptions } from "../src/night.ts";
import { RESUME_WINDOW_MS, endTime, findOpenNight, loadNight, parseClock, saveNight, specText, type FinalRecord } from "../src/night-state.ts";
import type { GitHubPort, Pick } from "../src/types.ts";
import { estimateChange } from "../src/timekeeper/calculator.ts";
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
function failing(gh: GitHubPort, method: keyof GitHubPort, message: string, state: { left: number }): GitHubPort {
  return new Proxy(gh, {
    get: (target, property) => {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (property === method) {
        return async (...args: unknown[]) => {
          if (state.left > 0) {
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

function setup(build: NightOptions["build"], overrides: Partial<NightOptions> = {}, root = tmp()) {
  const said = lines();
  const options: NightOptions = {
    runsRoot: join(root, "runs"),
    spec: { hours: 6 },
    now: () => at(1),
    io: said.io,
    build,
    sleep: async () => {},
    restartDelayMs: 0,
    ...overrides,
  };
  return { root, said, options, run: (extra: Partial<NightOptions> = {}) => runNight({ ...options, ...extra }) };
}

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
    // The end of the night: three whole-pipeline runs of master.
    const final = readJson<FinalRecord>(join(dir(root), "final.json"))!;
    expect(final).toMatchObject({ skipped: false, keep: true, beforeMs: 747_000, afterMs: 624_000, worstWaitMs: 1000, keptIds: ["exp-20261216-010000"] });
    expect(final.runs).toHaveLength(3);
    const labels = (readJson<{ dispatches: { label: string; ref: string }[] }>(join(root, "github.json"))!).dispatches.filter((d) => d.label.startsWith("night-"));
    expect(labels).toEqual([1, 2, 3].map((i) => ({ label: `night-2026-12-16/final-${i}`, only: "all", ref: "master" })));
    // The morning report: headline, experiment with links, spending.
    const morning = readFileSync(join(dir(root), "morning.md"), "utf8");
    expect(morning).toContain("Stage time: 12m27s before, 10m24s after.");
    expect(morning).toContain("exp-20261216-010000: KEPT");
    expect(morning).toContain("https://github.example/kartikangiras/typeorm/pull/1");
    expect(morning).toContain("## Needs you (YOUR CALL)");
    expect(morning).toContain("## Spending");
    // Every line of log.md has a timestamp; log.jsonl has the same events.
    const md = readFileSync(join(dir(root), "log.md"), "utf8").trim().split("\n");
    for (const line of md) expect(line, line).toMatch(/^- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \*\*/);
    const events = readJsonLines<LogEvent>(join(dir(root), "log.jsonl"));
    expect(events).toHaveLength(md.length);
    expect(events.filter((e) => e.experiment === "night").map((e) => e.step)).toEqual(expect.arrayContaining(["start", "stop", "final", "report"]));
    expect(s.said.out.join("\n")).toContain("no new experiment: the Analyst has no more ideas");
  });

  it("keeps the same end time and resumes after an error that stopped it; a finished night is not resumed", async () => {
    const root = tmp();
    const state = { left: 100 };
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "POST /pulls answered 403: Resource not accessible by personal access token", state) }) }), {}, root);
    const stopped = await s.run();
    expect(stopped.code).toBe(1);
    expect(stopped.state.fatal).toContain("Resource not accessible by personal access token");
    expect(stopped.state.done).toBeUndefined();
    expect(state.left).toBe(99); // a permanent error is not repeated
    expect(s.said.out.join("\n")).toContain("Run the same command again");
    // A plain morning report says what happened; nothing was kept, so there were no end-of-night runs.
    const plain = readFileSync(join(dir(root), "morning.md"), "utf8");
    expect(plain).toContain("The night did not reach its end-of-night comparison");
    expect(plain).toContain("The night stopped on an error that a repeat would not cure");
    // The token is fixed. The same command, much later, carries on with the end time it had.
    state.left = 0;
    const endsAt = stopped.state.endsAt;
    const again = await s.run({ now: () => at(2) });
    expect(again.code).toBe(0);
    expect(again.state.endsAt).toBe(endsAt);
    expect(again.state.startedAt).toBe(stopped.state.startedAt);
    expect(again.state.fatal).toBeUndefined();
    expect(again.state.done).toBe(true);
    expect(readdirSync(join(root, "runs"))).toEqual(["2026-12-16"]);
    expect(experiments(root)).toHaveLength(2);
    const dispatches = readJson<{ events: string[] }>(join(root, "github.json"))!.events;
    expect(dispatches.filter((e) => e === "create-pr:pit-crew/exp-20261216-010000")).toHaveLength(1);
    // Done: the same command now starts a new night in a folder of its own.
    const next = await s.run({ now: () => at(23) });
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

  it("gives up after 3 restarts and says so", async () => {
    const root = tmp();
    const state = { left: 100 };
    const waits: number[] = [];
    const s = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "connect ECONNRESET 140.82.112.5:443", state) }) }), { restartDelayMs: 10, sleep: async (ms) => void waits.push(ms) }, root);
    const result = await s.run();
    expect(result.code).toBe(1);
    expect(result.state.fatal).toMatch(/ECONNRESET.*restarted from its checkpoint 3 times/);
    expect(state.left).toBe(96); // the first try and three restarts
    expect(waits).toEqual([10, 20, 30]);
  });

  it("does not start an experiment that cannot finish, with the end-of-night runs, before the end", async () => {
    const root = tmp();
    const s = setup(nightBuild(root), { spec: { hours: 1 } }, root);
    const result = await s.run();
    expect(result.code).toBe(0);
    expect(result.state.stopReason).toMatch(/^not enough time for another experiment: it needs about \d+ minutes and the end-of-night runs \d+, and 60 are left$/);
    expect(existsSync(join(dir(root), "experiments"))).toBe(true);
    expect(experiments(root)).toEqual([]);
    expect(existsSync(join(root, "github.json"))).toBe(false);
    expect(readFileSync(join(dir(root), "morning.md"), "utf8")).toContain("Nothing was kept tonight, so the stage time stays at 12m27s");
    // With the estimates it is given, it does start.
    const fits = setup(nightBuild(root), { spec: { hours: 1 }, estimateExperiment: () => 20 * 60_000, estimateFinal: () => 20 * 60_000, now: () => at(2) }, root);
    expect((await fits.run()).state.experiments).toHaveLength(2);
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
  });

  it("finishes the unfinished experiment of an earlier night first, in the folder where it began", async () => {
    const root = tmp();
    const state = { left: 100 };
    const broken = setup(nightBuild(root, { instrument: (ports) => ({ gh: failing(ports.gh, "createPullRequest", "answered 403: no", state) }) }), {}, root);
    expect((await broken.run()).code).toBe(1);
    state.left = 0;
    // The next evening, another spec: a new night, which still finishes last night's experiment first.
    const next = setup(nightBuild(root), { spec: { hours: 5 }, now: () => at(23, 0, 17) }, root);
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
