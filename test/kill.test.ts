import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { git } from "../src/git.ts";
import type { SessionEvent } from "../src/fakes/tirion.ts";
import type { ExperimentRecord } from "../src/types.ts";
import { readJson, readJsonLines } from "../src/util.ts";

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "../src/fakes/crew-child.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** The crew as its own process. `env` can name the moment at which it kills itself. */
function crew(root: string, options: { flags?: object; delayMs?: number; env?: Record<string, string> } = {}): Promise<Exit> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD, root, JSON.stringify(options.flags ?? {}), String(options.delayMs ?? 0)], {
      env: { ...process.env, ...options.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

const freshRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "pitcrew-kill-"));
  roots.push(root);
  return root;
};

interface Snapshot {
  events: string[];
  sessions: SessionEvent[];
  record: ExperimentRecord;
  costUsd: number;
  branches: string[];
  /** Commits (on any branch) per Tirion session id in the message. */
  commitsBySession: Record<string, number>;
}

async function snapshot(root: string): Promise<Snapshot> {
  const gh = readJson<{ events: string[] }>(join(root, "github.json"))!;
  const runDir = join(root, "runs", "2026-12-16");
  const remote = join(root, "remote.git");
  const sessions = readJsonLines<SessionEvent>(join(root, "tirion-state", "sessions.jsonl"));
  const branches = (await git(remote, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).split("\n").filter(Boolean).sort();
  const commitsBySession: Record<string, number> = {};
  for (const id of new Set(sessions.map((s) => s.sessionId))) {
    const out = await git(remote, ["log", "--all", `--grep=Tirion-Session: ${id}$`, "--format=%H"]);
    commitsBySession[id] = out.split("\n").filter(Boolean).length;
  }
  const cost = readJson<Record<string, { usd: number }>>(join(runDir, "cost.json")) ?? {};
  return {
    events: gh.events,
    sessions,
    record: readJson<ExperimentRecord>(join(runDir, "experiments", "exp-001.json"))!,
    costUsd: Object.values(cost).reduce((sum, c) => sum + c.usd, 0),
    branches,
    commitsBySession,
  };
}

/** Whatever was killed, afterwards nothing ran twice and the outcome is the one a clean run gives. */
function expectSameAsCleanRun(actual: Snapshot, clean: Snapshot, options: { resumed?: string[]; killedAt?: string } = {}): void {
  const at = options.killedAt ?? "";
  const duplicated = actual.events.filter((e, i) => actual.events.indexOf(e) !== i);
  // No GitHub run, pull request or merge twice.
  expect(duplicated, `${at}: started twice`).toEqual([]);
  expect([...actual.events].sort()).toEqual([...clean.events].sort());
  // No Tirion session started twice; a session may continue only when Tirion itself was killed.
  const starts = actual.sessions.filter((s) => s.type === "start").map((s) => s.sessionId).sort();
  expect(starts).toEqual(clean.sessions.filter((s) => s.type === "start").map((s) => s.sessionId).sort());
  const resumed = actual.sessions.filter((s) => s.type === "resume").map((s) => s.sessionId);
  expect(resumed.sort()).toEqual([...(options.resumed ?? [])].sort());
  const finishes = actual.sessions.filter((s) => s.type === "finish").map((s) => s.sessionId).sort();
  expect(finishes).toEqual(clean.sessions.filter((s) => s.type === "finish").map((s) => s.sessionId).sort());
  // No branch twice, no commit twice.
  expect(actual.branches).toEqual(clean.branches);
  expect(actual.commitsBySession).toEqual(clean.commitsBySession);
  for (const count of Object.values(actual.commitsBySession)) expect(count).toBe(1);
  // The same verdict, rounds and checks; the cost is counted once.
  expect(actual.record.verdict).toBe(clean.record.verdict);
  expect(actual.record.merged).toBe(clean.record.merged);
  expect(actual.record.rounds.map((r) => r.pass)).toEqual(clean.record.rounds.map((r) => r.pass));
  expect(actual.record.inspection?.checks.map((c) => `${c.name}:${c.pass}`)).toEqual(clean.record.inspection?.checks.map((c) => `${c.name}:${c.pass}`));
  expect(actual.record.change?.pr.number).toBe(clean.record.change?.pr.number);
  expect(actual.costUsd).toBeCloseTo(clean.costUsd);
}

async function cleanRun(flags: object, delayMs = 0): Promise<{ snapshot: Snapshot; points: string[] }> {
  const root = freshRoot();
  const pointsFile = join(root, "points.txt");
  const exit = await crew(root, { flags, delayMs, env: { PITCREW_POINTS: pointsFile } });
  expect(exit.stderr.replace(/.*(Warning|trace-warnings).*\n?/g, "")).toBe("");
  expect(exit.code).toBe(0);
  const points = existsSync(pointsFile) ? readFileSync(pointsFile, "utf8").split("\n").filter(Boolean) : [];
  return { snapshot: await snapshot(root), points };
}

/** The moments worth killing at: both ends of every step, and the first and last call of each kind in each step, before and after. */
function killPoints(points: string[], only?: string): string[] {
  const chosen = new Set<string>();
  const groups = new Map<string, string[]>();
  for (const point of points) {
    const call = /^(.+)#(\d+)\/(before|after)$/.exec(point);
    if (!call) {
      chosen.add(point);
      continue;
    }
    const list = groups.get(call[1]!) ?? [];
    if (!list.includes(`${call[1]}#${call[2]}`)) list.push(`${call[1]}#${call[2]}`);
    groups.set(call[1]!, list);
  }
  for (const calls of groups.values()) {
    for (const call of new Set([calls[0]!, calls[calls.length - 1]!])) {
      chosen.add(`${call}/before`);
      chosen.add(`${call}/after`);
    }
  }
  return [...chosen].filter((point) => only === undefined || point.startsWith(`${only}/`));
}

async function inBatches<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(work));
}

describe("kill the crew at a random moment and start it again", () => {
  it("names the moments it will kill at", async () => {
    const clean = await cleanRun({});
    expect(clean.snapshot.record.verdict).toBe("KEPT");
    const points = killPoints(clean.points);
    for (const step of ["pick", "change", "gate", "time", "inspect", "confirm", "merge", "record"]) {
      expect(points).toContain(`${step}/start`);
      expect(points).toContain(`${step}/end`);
    }
    for (const call of ["change/prepareBranch#1/after", "change/launch#1/before", "change/commitAndPush#1/after", "change/createPullRequest#1/before", "time/dispatch#1/before", "time/dispatch#12/after", "inspect/dispatch#1/before", "confirm/dispatch#12/after", "merge/mergePullRequest#1/before"]) {
      expect(points, call).toContain(call);
    }
  });

  it("after a kill at any step, a restart finishes with nothing run twice", async () => {
    const clean = await cleanRun({});
    const points = killPoints(clean.points);
    expect(points.length).toBeGreaterThan(40);
    await inBatches(points, 4, async (point) => {
      const root = freshRoot();
      const first = await crew(root, { env: { PITCREW_KILL: point } });
      expect(first.signal, `${point} should have killed the first process`).toBe("SIGKILL");
      const second = await crew(root);
      expect(second.code, `${point}: restart failed: ${second.stderr.slice(-400)}`).toBe(0);
      expect(second.stdout).toContain("done KEPT");
      expectSameAsCleanRun(await snapshot(root), clean.snapshot, { killedAt: point });
    });
  });

  it("survives being killed twice in a row", async () => {
    const clean = await cleanRun({});
    for (const [a, b] of [
      ["time/dispatch#3/after", "time/dispatch#1/before"],
      ["change/commitAndPush#1/before", "change/createPullRequest#1/after"],
      ["inspect/launch#1/after", "inspect/commitAndPush#1/before"],
      ["merge/mergePullRequest#1/after", "merge/start"],
    ] as const) {
      const root = freshRoot();
      expect((await crew(root, { env: { PITCREW_KILL: a } })).signal).toBe("SIGKILL");
      expect((await crew(root, { env: { PITCREW_KILL: b } })).signal, `${a} then ${b}`).toBe("SIGKILL");
      expect((await crew(root)).code).toBe(0);
      expectSameAsCleanRun(await snapshot(root), clean.snapshot, { killedAt: `${a} then ${b}` });
    }
  });

  it("after a kill during the gate's fix, a restart finishes with nothing run twice", async () => {
    const flags = { lintIssue: true };
    const clean = await cleanRun(flags);
    expect(clean.snapshot.record.change?.fixSessions).toEqual(["exp-001-fix-1"]);
    const points = killPoints(clean.points, "gate");
    expect(points).toContain("gate/launch#1/after");
    await inBatches(points, 4, async (point) => {
      const root = freshRoot();
      expect((await crew(root, { flags, env: { PITCREW_KILL: point } })).signal).toBe("SIGKILL");
      const second = await crew(root, { flags });
      expect(second.code, `${point}: ${second.stderr.slice(-400)}`).toBe(0);
      expectSameAsCleanRun(await snapshot(root), clean.snapshot, { killedAt: point });
    });
  });

  for (const session of ["exp-001-change", "exp-001-plant"]) {
    it(`Tirion outlives us: killed while ${session} runs, the restart waits for the same session and does not start another`, async () => {
      const delayMs = 1500;
      const clean = await cleanRun({}, delayMs);
      const root = freshRoot();
      const first = await crew(root, { delayMs, env: { PITCREW_KILL: `tirion-running:${session}` } });
      expect(first.signal).toBe("SIGKILL");
      const lock = join(root, "tirion-state", "locks", `${session}.pid`);
      expect(existsSync(lock), "Tirion is still working").toBe(true);
      const pid = Number(readFileSync(lock, "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
      const second = await crew(root, { delayMs });
      expect(second.code, second.stderr.slice(-400)).toBe(0);
      expect(second.stdout).toContain("done KEPT");
      const after = await snapshot(root);
      expectSameAsCleanRun(after, clean.snapshot);
      expect(after.sessions.filter((s) => s.sessionId === session).map((s) => s.type)).toEqual(["start", "finish"]);
    });

    it(`Tirion is killed too: the restart continues ${session} under the same id`, async () => {
      const delayMs = 1500;
      const clean = await cleanRun({}, delayMs);
      const root = freshRoot();
      expect((await crew(root, { delayMs, env: { PITCREW_KILL: `tirion-running:${session}` } })).signal).toBe("SIGKILL");
      const lock = join(root, "tirion-state", "locks", `${session}.pid`);
      process.kill(Number(readFileSync(lock, "utf8")), "SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const second = await crew(root, { delayMs });
      expect(second.code, second.stderr.slice(-400)).toBe(0);
      const after = await snapshot(root);
      expectSameAsCleanRun(after, clean.snapshot, { resumed: [session] });
      expect(after.sessions.filter((s) => s.sessionId === session).map((s) => s.type)).toEqual(["start", "resume", "finish"]);
    });
  }
});

// The overnight loop and the end-of-night step: kill the crew at any moment of a whole night and run the same command again.
const NIGHT_CHILD = join(dirname(fileURLToPath(import.meta.url)), "../src/fakes/night-child.ts");
const FIRST = "exp-20261216-010000";
const SECOND = "exp-20261216-010001";

function nightCrew(root: string, options: { delayMs?: number; env?: Record<string, string> } = {}): Promise<Exit> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [NIGHT_CHILD, root, "{}", String(options.delayMs ?? 0)], { env: { ...process.env, ...options.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

interface NightSnapshot {
  events: string[];
  sessions: SessionEvent[];
  records: Record<string, { verdict?: string; merged?: boolean; pr?: number }>;
  costUsd: number;
  branches: string[];
  commitsBySession: Record<string, number>;
  final: unknown;
  morning: string;
  state: { done?: boolean; endsAt: string; startedAt: string; stopReason?: string; experiments: { id: string }[] };
  log: string[];
}

function normalizeFinal(final: { runs: { url: string; id: number }[] } | null): unknown {
  if (final === null) return null;
  const copy = structuredClone(final) as Record<string, unknown> & { runs: Record<string, unknown>[] };
  delete copy.ranAt; // the moment it was written moves with the fake clock
  for (const run of copy.runs) {
    delete run.url;
    delete run.id;
  }
  return copy;
}

async function nightSnapshot(root: string): Promise<NightSnapshot> {
  const gh = readJson<{ events: string[] }>(join(root, "github.json"))!;
  const night = join(root, "runs", "2026-12-16");
  const remote = join(root, "remote.git");
  const sessions = readJsonLines<SessionEvent>(join(root, "tirion-state", "sessions.jsonl"));
  const branches = (await git(remote, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).split("\n").filter(Boolean).sort();
  const commitsBySession: Record<string, number> = {};
  for (const id of new Set(sessions.map((s) => s.sessionId))) {
    commitsBySession[id] = (await git(remote, ["log", "--all", `--grep=Tirion-Session: ${id}$`, "--format=%H"])).split("\n").filter(Boolean).length;
  }
  const records: NightSnapshot["records"] = {};
  for (const id of [FIRST, SECOND]) {
    const record = readJson<ExperimentRecord>(join(night, "experiments", `${id}.json`));
    if (record) records[id] = { verdict: record.verdict, merged: record.merged, pr: record.change?.pr.number };
  }
  const cost = readJson<Record<string, { usd: number }>>(join(night, "cost.json")) ?? {};
  const state = readJson<NightSnapshot["state"]>(join(night, "night.json"))!;
  return {
    events: gh.events,
    sessions,
    records,
    costUsd: Object.values(cost).reduce((sum, c) => sum + c.usd, 0),
    branches,
    commitsBySession,
    // GitHub numbers parallel runs in the order the dispatches arrive, which differs from one process to the next: compare without the numbers.
    final: normalizeFinal(readJson<{ runs: { url: string; id: number }[] }>(join(night, "final.json"))),
    // The run numbers and the count of heartbeat lines (one more for every start of the process) differ between a clean night and a killed one.
    morning: readFileSync(join(night, "morning.md"), "utf8").replace(/runs\/\d+/g, "runs/N").replace(/Heartbeat lines in the log: \d+/, "Heartbeat lines in the log: N"),
    state,
    log: readJsonLines<{ experiment: string; step: string }>(join(night, "log.jsonl")).filter((e) => e.experiment === "night").map((e) => e.step),
  };
}

/** Whatever was killed, afterwards nothing ran twice and the night ends as a clean night does. */
function expectSameNight(actual: NightSnapshot, clean: NightSnapshot, at: string): void {
  const duplicated = actual.events.filter((e, i) => actual.events.indexOf(e) !== i);
  expect(duplicated, `${at}: started twice`).toEqual([]); // no run, pull request or merge twice, the end-of-night runs included
  expect([...actual.events].sort(), at).toEqual([...clean.events].sort());
  const starts = (s: NightSnapshot) => s.sessions.filter((e) => e.type === "start").map((e) => e.sessionId).sort();
  expect(starts(actual), at).toEqual(starts(clean));
  expect(actual.sessions.filter((e) => e.type === "finish").map((e) => e.sessionId).sort(), at).toEqual(clean.sessions.filter((e) => e.type === "finish").map((e) => e.sessionId).sort());
  expect(actual.branches, at).toEqual(clean.branches);
  expect(actual.commitsBySession, at).toEqual(clean.commitsBySession);
  for (const count of Object.values(actual.commitsBySession)) expect(count).toBe(1);
  expect(actual.records, at).toEqual(clean.records);
  expect(actual.costUsd, at).toBeCloseTo(clean.costUsd);
  expect(actual.final, at).toEqual(clean.final);
  expect(actual.morning, at).toBe(clean.morning);
  expect(actual.state, at).toEqual(clean.state); // the same end time, the same experiments, done
}

async function cleanNight(delayMs = 0): Promise<{ snapshot: NightSnapshot; points: string[] }> {
  const root = freshRoot();
  const pointsFile = join(root, "points.txt");
  const exit = await nightCrew(root, { delayMs, env: { PITCREW_POINTS: pointsFile } });
  expect(exit.stderr.replace(/.*(Warning|trace-warnings).*\n?/g, "")).toBe("");
  expect(exit.code, exit.stdout).toBe(0);
  return { snapshot: await nightSnapshot(root), points: readFileSync(pointsFile, "utf8").split("\n").filter(Boolean) };
}

describe("kill the overnight crew at a random moment of the night and start the same command again", () => {
  it("a clean night keeps one experiment, ends with a comparison of master and writes the morning report", async () => {
    const clean = await cleanNight();
    expect(clean.snapshot.records).toEqual({ [FIRST]: { verdict: "KEPT", merged: true, pr: 1 }, [SECOND]: { verdict: "THROWN_OUT" } });
    expect(clean.snapshot.state).toMatchObject({ done: true, stopReason: "the Analyst has no more ideas" });
    expect(clean.snapshot.final).toMatchObject({ skipped: false, keep: true });
    expect(clean.snapshot.events.filter((e) => e.startsWith("dispatch:night-2026-12-16/final-"))).toHaveLength(3);
    // The time left after the comparison goes to re-measuring master, one run at a time: two, as the fake clock moves three hours for each.
    expect(clean.snapshot.events.filter((e) => e.startsWith("dispatch:night-2026-12-16/remeasure-"))).toEqual(["dispatch:night-2026-12-16/remeasure-1", "dispatch:night-2026-12-16/remeasure-2"]);
    expect(clean.snapshot.morning).toContain("Stage time: 12m27s before");
    expect(clean.snapshot.morning).toContain("Re-measuring master with the time left: 2 more whole-pipeline run(s), 2 usable");
    for (const point of ["night/loop", "night/final/start", "night/final/end", "night/remeasure/1", "night/remeasure/2", "final/dispatch#4/before", "final/dispatch#5/after", "night/report/start", "night/report/end", "night/done", "final/dispatch#1/before", "final/dispatch#3/after", "next/pick/start", "next/record/end"]) {
      expect(clean.points, point).toContain(point);
    }
  });

  it("after a kill at any moment, the same command carries on with nothing run twice", async () => {
    const clean = await cleanNight();
    // Every moment of the loop, the end-of-night step and the second experiment; the first experiment's step edges and
    // the calls that change the outside world (the existing tests above cover each of those in detail).
    const points = killPoints(clean.points).filter((point) => point !== "night/done").filter((point) => /^(night|final|next)\//.test(point) || /^(pick|change|gate|time|inspect|confirm|merge|record)\/(start|end)$/.test(point) || /^(change\/commitAndPush#1\/after|change\/createPullRequest#1\/before|merge\/mergePullRequest#1\/after)$/.test(point));
    expect(points.length).toBeGreaterThan(30);
    await inBatches(points, 4, async (point) => {
      const root = freshRoot();
      const first = await nightCrew(root, { env: { PITCREW_KILL: point } });
      expect(first.signal, `${point} should have killed the first process`).toBe("SIGKILL");
      const second = await nightCrew(root);
      expect(second.code, `${point}: restart failed: ${second.stdout.slice(-400)} ${second.stderr.slice(-400)}`).toBe(0);
      expectSameNight(await nightSnapshot(root), clean.snapshot, point);
    });
  });

  it("survives being killed in the loop, then in the end-of-night step, then in the report", async () => {
    const clean = await cleanNight();
    for (const chain of [
      ["night/loop", "final/dispatch#2/before", "night/report/start"],
      ["next/pick/start", "final/dispatch#1/after", "night/report/end"],
      // (A kill at night/done comes after the night is saved as done: the same command then begins a new night, which is not a restart.)
      ["merge/mergePullRequest#1/after", "night/final/end", "night/remeasure/2"],
      // The comparison, then the re-measuring: a run dispatched before a kill is found again by its label, never dispatched twice.
      // (The dispatch counts start again in every process.)
      ["final/dispatch#3/after", "night/remeasure/1", "final/dispatch#1/after", "night/remeasure/2", "final/dispatch#1/before"],
    ]) {
      const root = freshRoot();
      for (const point of chain) expect((await nightCrew(root, { env: { PITCREW_KILL: point } })).signal, chain.join(" then ")).toBe("SIGKILL");
      const last = await nightCrew(root);
      expect(last.code, last.stdout).toBe(0);
      expectSameNight(await nightSnapshot(root), clean.snapshot, chain.join(" then "));
    }
  });

  for (const session of [`${FIRST}-change`, `${FIRST}-plant`]) {
    it(`Tirion outlives us: killed while ${session} runs, the same command waits for the same session`, async () => {
      const delayMs = 1500;
      const clean = await cleanNight(delayMs);
      const root = freshRoot();
      expect((await nightCrew(root, { delayMs, env: { PITCREW_KILL: `tirion-running:${session}` } })).signal).toBe("SIGKILL");
      expect(existsSync(join(root, "tirion-state", "locks", `${session}.pid`)), "Tirion is still working").toBe(true);
      const second = await nightCrew(root, { delayMs });
      expect(second.code, second.stderr.slice(-400)).toBe(0);
      const after = await nightSnapshot(root);
      expectSameNight(after, clean.snapshot, session);
      expect(after.sessions.filter((s) => s.sessionId === session).map((s) => s.type)).toEqual(["start", "finish"]);
    });
  }
});
