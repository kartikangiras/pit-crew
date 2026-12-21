import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GROUND_RULES, Mechanic, RESUME_NOTICE, resumePrompt, withGroundRules, type TirionExit, type TirionLaunch } from "../src/mechanic.ts";
import { shortSummary, stderrSummary } from "../src/util.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const task = { sessionId: "exp-20261221-001056-change", prompt: "Split the Oracle test job into two parts, the way cockroachdb is already split.", cwd: "/checkout" };
const done = { exit_code: 0, outcome: { status: "completed" }, tools: { calls: 3, successes: 3, errors: 0, denials: 0 }, usage: { turn: { estimated_usd_micros: 61_000 } } };
const refusedFile = { exit_code: 1, exit_classification: "permission_fail", outcome: { status: "failed" }, incomplete: { reason: "fail_on_ask" }, tools: { calls: 7, successes: 7, errors: 0, denials: 0 } };
const REFUSAL = "error: Tirion exited 1: non-interactive prompt requested permission; this permission needs an explicit non-interactive choice";

type Step = (launch: TirionLaunch) => TirionExit;
function setup(steps: Step[], preexisting?: object) {
  const dir = mkdtempSync(join(tmpdir(), "pitcrew-resume-"));
  roots.push(dir);
  const file = join(dir, `${task.sessionId}.result.json`);
  if (preexisting) writeFileSync(file, JSON.stringify(preexisting));
  const launches: TirionLaunch[] = [];
  const mechanic = new Mechanic(
    {
      launch: async (launch) => {
        launches.push(launch);
        return steps.shift()!(launch);
      },
    },
    { resultsDir: dir, pollMs: 1, sleep: async () => {} },
  );
  const write = (body: object) => writeFileSync(file, JSON.stringify(body));
  return { mechanic, launches, write, file };
}

describe("a request refused by the permission policy", () => {
  it("resumes the same session once, with the notice, the ground rules and the full task, and goes on", async () => {
    const s = setup([
      () => (s.write(refusedFile), { exitCode: 1, stdout: "", stderr: REFUSAL }),
      () => (s.write(done), { exitCode: 0, stdout: "", stderr: "" }),
    ]);
    const outcome = await s.mechanic.run(task);
    expect(outcome).toMatchObject({ ok: true, problem: null, costMicros: 61_000 });
    expect(s.launches).toHaveLength(2);
    expect(s.launches[0]!.prompt).toBe(withGroundRules(task.prompt));
    const resumed = s.launches[1]!;
    expect(resumed.prompt).toBe(resumePrompt(task.prompt));
    expect(resumed.prompt.startsWith(RESUME_NOTICE)).toBe(true);
    expect(RESUME_NOTICE).toContain("refused by the permission policy");
    expect(RESUME_NOTICE).toContain("edit and file tools only");
    expect(resumed.prompt).toContain(GROUND_RULES);
    expect(resumed.prompt).toContain(task.prompt);
    // The same session and the same result file; nothing else about the launch changes, so no other permission mode is asked for.
    expect(resumed.sessionId).toBe(s.launches[0]!.sessionId);
    expect(resumed.resultFile).toBe(s.launches[0]!.resultFile);
    expect(Object.keys(resumed).sort()).toEqual(["cwd", "prompt", "resultFile", "sessionId"]);
  });
  it("reads the refusal from stderr when the result file has no classification", async () => {
    const s = setup([
      () => (s.write({ exit_code: 1, outcome: { status: "failed" } }), { exitCode: 1, stdout: "", stderr: "non-interactive prompt requested permission: NetCommand(pnpm install *)" }),
      () => (s.write(done), { exitCode: 0, stdout: "", stderr: "" }),
    ]);
    expect((await s.mechanic.run(task)).ok).toBe(true);
    expect(s.launches).toHaveLength(2);
    const bare = setup([() => ({ exitCode: 1, stdout: "", stderr: "this permission needs an explicit non-interactive choice" }), () => (bare.write(done), { exitCode: 0, stdout: "", stderr: "" })]);
    expect((await bare.mechanic.run(task)).ok).toBe(true); // no result file at all
    expect(bare.launches[1]!.prompt.startsWith(RESUME_NOTICE)).toBe(true);
  });
  it("trusts the result file's classification over stderr's words when it has one", async () => {
    const s = setup([() => (s.write({ exit_code: 1, exit_classification: "model_error", outcome: { status: "failed" } }), { exitCode: 1, stdout: "", stderr: "requested permission" })]);
    const outcome = await s.mechanic.run(task);
    expect(s.launches).toHaveLength(1); // not resumed
    expect(outcome).toMatchObject({ ok: false, problem: "Tirion exited 1: requested permission" });
  });
  it("is final at the second refusal, and says so", async () => {
    const s = setup([() => (s.write(refusedFile), { exitCode: 1, stdout: "", stderr: REFUSAL }), () => (s.write(refusedFile), { exitCode: 1, stdout: "", stderr: REFUSAL })]);
    const outcome = await s.mechanic.run(task);
    expect(s.launches).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    expect(outcome.problem).toBe(`Tirion exited 1: ${REFUSAL} (the permission policy refused a request again after the session was resumed once)`);
  });
  it("does not resume for another failure of exit 1, or for the other exit codes", async () => {
    const other = setup([() => ({ exitCode: 1, stdout: "", stderr: "error: the model refused the prompt" })]);
    expect((await other.mechanic.run(task)).problem).toBe("Tirion exited 1: error: the model refused the prompt");
    expect(other.launches).toHaveLength(1);
    const timeout = setup([() => ({ exitCode: 143, stdout: "", stderr: REFUSAL })]);
    expect((await timeout.mechanic.run(task)).problem).toBe("Tirion ran out of time");
  });
});

describe("a restart around the resume", () => {
  it("goes straight to the resume when the result file already says a request was refused, and a second refusal is final", async () => {
    const s = setup([() => ({ exitCode: 1, stdout: "", stderr: REFUSAL })], refusedFile);
    const outcome = await s.mechanic.run(task);
    expect(s.launches).toHaveLength(1); // the first, refused attempt is not repeated
    expect(s.launches[0]!.prompt).toBe(resumePrompt(task.prompt));
    expect(outcome.ok).toBe(false);
    expect(outcome.problem).toContain("after the session was resumed once");
  });
  it("waits for the resumed session that still runs, as it does for any session, and takes its result", async () => {
    const busy: Step = () => ({ exitCode: 1, stdout: "", stderr: "session exp-20261221-001056-change runs in another Tirion process" });
    const s = setup([busy, busy, () => (s.write(done), { exitCode: 0, stdout: "", stderr: "" })], refusedFile);
    const outcome = await s.mechanic.run(task);
    expect(outcome.ok).toBe(true);
    expect(s.launches).toHaveLength(3);
    for (const launch of s.launches) expect(launch.prompt).toBe(resumePrompt(task.prompt)); // never the first prompt again
  });
  it("does not launch at all when the resumed session finished while we were down", async () => {
    const s = setup([], done);
    expect((await s.mechanic.run(task)).ok).toBe(true);
    expect(s.launches).toEqual([]);
  });
});

describe("what a failure says", () => {
  it("shows the lines of stderr that begin with error:, whole, not a tail cut mid-word", async () => {
    const stderr = ["warn: slow", "error: tool failed", "  at something", "ERROR: second one", "info: bye"].join("\n");
    expect(stderrSummary(stderr)).toBe("error: tool failed | ERROR: second one");
    const s = setup([() => ({ exitCode: 2, stdout: "", stderr })]);
    expect((await s.mechanic.run(task)).problem).toBe("Tirion exited 2: error: tool failed | ERROR: second one");
  });
  it("keeps to 300 characters with whole lines, and cuts a single long line with an ellipsis", () => {
    const many = Array.from({ length: 30 }, (_, i) => `error: failure number ${i} with some words`).join("\n");
    const text = stderrSummary(many);
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text.startsWith("error: failure number 0 with some words | error: failure number 1")).toBe(true);
    expect(text.endsWith("words")).toBe(true); // a whole line
    const long = stderrSummary(`error: ${"x".repeat(500)}`);
    expect(long).toHaveLength(300);
    expect(long.endsWith("…")).toBe(true);
  });
  it("falls back to the last whole lines when there is no error: line", () => {
    expect(stderrSummary("")).toBe("");
    expect(stderrSummary("boom")).toBe("boom");
    expect(stderrSummary("a\n\nb\nc\n")).toBe("a | b | c");
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i} of the output`);
    const tail = stderrSummary(lines.join("\n"));
    expect(tail.length).toBeLessThanOrEqual(300);
    expect(tail.endsWith("line 39 of the output")).toBe(true);
    expect(tail.startsWith("line ")).toBe(true);
    expect(stderrSummary("y".repeat(400))).toHaveLength(300);
  });
  it("is used for the exit 0 without a result, and for a lost connection", async () => {
    const quiet = setup([() => ({ exitCode: 0, stdout: "", stderr: "error: could not write the result\nnote" })]);
    expect((await quiet.mechanic.run(task)).problem).toContain("does not say completed; stderr ended: error: could not write the result");
    const lost = setup([1, 2, 3].map(() => () => ({ exitCode: 75, stdout: "", stderr: "error: connection lost\nretry later" })));
    await expect(lost.mechanic.run(task)).rejects.toThrow("3 times: error: connection lost");
  });
});

describe("a short summary of a bug", () => {
  it("is the first sentence, on one line, at most 160 characters", () => {
    expect(shortSummary("The Oracle job no longer runs the whole suite. The new shard step only selects files.\nMore.")).toBe("The Oracle job no longer runs the whole suite.");
    expect(shortSummary("No full stop here")).toBe("No full stop here");
    expect(shortSummary("  spaced \n out.  ")).toBe("spaced out.");
    const long = shortSummary(`${"word ".repeat(80)}end. Next.`);
    expect(long.length).toBeLessThanOrEqual(160);
    expect(long.endsWith("…")).toBe(true);
    expect(shortSummary("")).toBe("");
  });
});
