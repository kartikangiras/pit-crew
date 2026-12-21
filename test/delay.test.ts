import { rmSync } from "node:fs";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Analyst, validatePick } from "../src/agents.ts";
import { Experiment } from "../src/experiment.ts";
import { PICK, createHarness, jobTable, type Harness } from "../src/fakes/harness.ts";
import { checkDiff, diffProblems, waitProblems } from "../src/inspector/checks.ts";
import { DELAY_NOTE, GROUND_RULES, taskFor, type TirionLaunch } from "../src/mechanic.ts";
import { TIMER_STARTUP_MS, applyModification, simulateStage, type SimJob } from "../src/timekeeper/calculator.ts";
import type { Pick } from "../src/types.ts";
import { runExperiment } from "../src/workflow.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TESTS_LINUX = ".github/workflows/tests-linux.yml";
const TESTS_WINDOWS = ".github/workflows/tests-windows.yml";

/** A diff that adds a whole file. */
function newFile(path: string, body: string): string {
  const lines = body.split("\n");
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
}

/** A diff with one hunk of an existing file: the lines as they are written in the diff, with their ` `, `+` or `-`. */
function hunk(path: string, lines: string): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -10,6 +10,8 @@ jobs:\n${lines}\n`;
}

describe("a wait added inside a test job is refused", () => {
  it("rejects a sleep added to a job of tests-linux.yml that checks out the code", () => {
    const diff = hunk(TESTS_LINUX, "   oracle:\n     runs-on: ubuntu-latest\n     steps:\n       - uses: actions/checkout@v4\n+      - run: sleep 120\n       - run: pnpm test");
    expect(waitProblems(diff)).toEqual([`added a wait (sleep 120) inside a test job (oracle in ${TESTS_LINUX}); make a delay with needs: on a timer job`]);
    const check = checkDiff(diff);
    expect(check).toMatchObject({ name: "diff-clean", pass: false });
    expect(check.detail).toContain("added a wait (sleep 120) inside a test job");
  });
  it("rejects Start-Sleep and timeout too, in tests-windows.yml and in a multi-line script", () => {
    expect(waitProblems(hunk(TESTS_WINDOWS, "   sqljs:\n     steps:\n+      - run: Start-Sleep -Seconds 60\n       - run: pnpm test"))).toHaveLength(1);
    expect(waitProblems(hunk(TESTS_LINUX, "   oracle:\n     steps:\n+      - run: timeout 30\n       - run: pnpm test"))).toHaveLength(1);
    expect(waitProblems(hunk(TESTS_LINUX, "   oracle:\n     steps:\n       - run: |\n           pnpm build\n+          sleep 10\n           pnpm test"))).toHaveLength(1);
    expect(waitProblems(hunk(TESTS_LINUX, "   oracle:\n     steps:\n+      - run: sudo sleep 5 && pnpm test"))).toHaveLength(1);
  });
  it("rejects a wait in any job that checks out the code or runs tests, in any workflow file, and in a job whose start is not in the diff", () => {
    expect(waitProblems(newFile(".github/workflows/other.yml", "jobs:\n  check:\n    steps:\n      - uses: actions/checkout@v4\n      - run: sleep 5"))).toHaveLength(1);
    expect(waitProblems(newFile(".github/workflows/other.yml", "jobs:\n  check:\n    steps:\n      - run: pnpm test\n      - run: sleep 5"))).toHaveLength(1);
    const unknown = hunk(".github/workflows/other.yml", "       - run: pnpm lint\n+      - run: sleep 5");
    expect(waitProblems(unknown)).toEqual(["added a wait (sleep 5) in a job that may check out the code or run tests; make a delay with needs: on a timer job"]);
    expect(waitProblems("+      - run: sleep 5\n")).toHaveLength(1); // a diff without headers
  });
  it("allows a timer job: a job with no checkout and no test step whose steps only wait, with the delayed jobs depending on it", () => {
    const diff = hunk(TESTS_LINUX, " jobs:\n+  timer:\n+    runs-on: ubuntu-latest\n+    steps:\n+      - run: sleep 120\n   oracle:\n+    needs: timer\n     runs-on: ubuntu-latest\n     steps:\n       - uses: actions/checkout@v4");
    expect(waitProblems(diff)).toEqual([]);
    expect(checkDiff(diff).pass).toBe(true);
    expect(waitProblems(newFile(TESTS_LINUX, "jobs:\n  timer:\n    steps:\n      - run: |\n          sleep 30\n          sleep 90\n  oracle:\n    needs: timer\n    steps:\n      - run: pnpm test"))).toEqual([]);
    expect(waitProblems(newFile(TESTS_WINDOWS, "jobs:\n  timer:\n    runs-on: windows-latest\n    steps:\n      - shell: pwsh\n        run: Start-Sleep -Seconds 60"))).toEqual([]);
  });
  it("is not fooled by a timer job that also checks out the code, runs a test or does something else", () => {
    expect(waitProblems(newFile(TESTS_LINUX, "jobs:\n  timer:\n    steps:\n      - uses: actions/checkout@v4\n      - run: sleep 60"))).toHaveLength(1);
    expect(waitProblems(newFile(TESTS_LINUX, "jobs:\n  timer:\n    steps:\n      - run: sleep 60\n      - run: pnpm test"))).toHaveLength(1);
    expect(waitProblems(newFile(TESTS_LINUX, "jobs:\n  timer:\n    steps:\n      - run: sleep 60 && echo done"))).toHaveLength(1); // a file of the test workflows
    expect(waitProblems(newFile("release.yml", "jobs:\n  notify:\n    steps:\n      - run: sleep 5; echo done"))).toEqual([]); // not a test job, not a timer job: no concern of this rule
  });
  it("does not take the `timeout-minutes:` key, a comment, a step's name or another file for a wait", () => {
    expect(waitProblems(hunk(TESTS_LINUX, "   oracle:\n     steps:\n+      - name: Sleep a bit\n+        timeout-minutes: 30\n+      # sleep 60\n+      - run: pnpm test"))).toEqual([]);
    expect(waitProblems(hunk("src/driver/oracle/OracleDriver.ts", "   oracle:\n+  await sleep(5)\n+  sleep 5"))).toEqual([]);
    expect(waitProblems("")).toEqual([]);
    expect(waitProblems("+  run: pnpm test\n")).toEqual([]);
    expect(diffProblems("+  run: pnpm test\n")).toEqual([]);
  });
  it("shortens a long command in its message", () => {
    const long = `sleep ${"1".repeat(200)}`;
    const [problem] = waitProblems(hunk(TESTS_LINUX, `   oracle:\n     steps:\n+      - run: ${long}`));
    expect(problem!.length).toBeLessThan(260);
    expect(problem).toContain("…");
  });
});

describe("the calculator counts a delay by how it is made", () => {
  const table: SimJob[] = [
    { name: "tests-linux (22) / oracle", durationMs: 600_000 },
    { name: "tests-linux (26) / oracle", durationMs: 600_000 },
    { name: "tests-linux (22) / lint", durationMs: 100_000 },
  ];
  const mod = { match: "lint", readyAfterMs: 120_000 };

  it("through needs: the jobs hold no machine, and one timer job holds one for the delay plus its start-up", () => {
    const out = applyModification(table, { ...mod, delayVia: "needs" });
    expect(out).toEqual([
      { name: "tests-linux (22) / oracle", durationMs: 600_000 },
      { name: "tests-linux (26) / oracle", durationMs: 600_000 },
      { name: "tests-linux (22) / lint", durationMs: 100_000, readyMs: 120_000 },
      { name: "timer (wait 120s)", durationMs: 120_000 + TIMER_STARTUP_MS, readyMs: 0 },
    ]);
    expect(TIMER_STARTUP_MS).toBe(15_000);
  });
  it("by any other way the job is ready at its normal time and holds its machine for the delay plus its own duration", () => {
    const out = applyModification(table, mod);
    expect(out).toHaveLength(3); // no timer job
    expect(out[2]).toEqual({ name: "tests-linux (22) / lint", durationMs: 220_000, readyMs: 0 });
  });
  it("gives different results: with one machine the timer's start-up is the only difference to a sleep", () => {
    const through = simulateStage(applyModification(table, { ...mod, delayVia: "needs" }), { machines: 1, trials: 50 });
    const sleeping = simulateStage(applyModification(table, mod), { machines: 1, trials: 50 });
    expect(through).toBe(600_000 * 2 + 100_000 + 135_000);
    expect(sleeping).toBe(600_000 * 2 + 220_000);
    expect(through).not.toBe(sleeping);
  });
  it("adds no timer job when nothing matches or nothing is delayed, and one only for the whole modification", () => {
    expect(applyModification(table, { match: "nothing-matches", readyAfterMs: 60_000, delayVia: "needs" })).toHaveLength(3);
    expect(applyModification(table, { match: "lint", delayVia: "needs" })).toHaveLength(3);
    expect(applyModification(table, { match: "oracle", readyAfterMs: 60_000, delayVia: "needs" }).filter((j) => j.name.startsWith("timer"))).toHaveLength(1);
  });
});

describe("the Analyst and the pick check", () => {
  const delayed = (extra: object = {}): Pick => ({ ...PICK, kind: "pipeline", db: "all", modification: { match: "lint", readyAfterMs: 120_000, ...extra } }) as Pick;

  it("refuses a delay without delayVia: needs, and accepts it with", () => {
    expect(() => validatePick(delayed())).toThrow(/a delay is made only through needs: set "delayVia":"needs"/);
    expect(() => validatePick(delayed({ delayVia: "sleep" }))).toThrow(/delayVia/);
    expect(validatePick(delayed({ delayVia: "needs" })).modification).toMatchObject({ readyAfterMs: 120_000, delayVia: "needs" });
    // No delay: no field needed. A job pick keeps the field it was given.
    expect(() => validatePick({ ...PICK } as Pick)).not.toThrow();
    expect(validatePick({ ...PICK, modification: { ...PICK.modification, readyAfterMs: 60_000, delayVia: "needs" } } as Pick).modification.delayVia).toBe("needs");
  });
  it("is told how a job is delayed, and sends a delay without delayVia back with the reason", async () => {
    const requests: string[] = [];
    const answers = [JSON.stringify(delayed()), JSON.stringify(PICK)];
    const model = functionModel({
      id: "fake-analyst",
      respond: (request) => {
        requests.push(JSON.stringify(request.messages));
        return answers.shift() ?? "{}";
      },
    });
    const pitch = await new Analyst({ id: model.id, providers: [model] }).pick({ jobs: jobTable(), backlog: ["Start the long jobs first"], history: [] });
    expect(pitch?.pick.idea).toBe(PICK.idea);
    const system = requests[0]!;
    expect(system).toContain("A job is delayed ONLY by making it depend (needs:) on a short timer job");
    expect(system).toContain("Never sleep inside the delayed job");
    expect(system).toContain("matrix calls of reusable workflows");
    expect(system).toContain('\\"delayVia\\":\\"needs\\"');
    expect(requests[1]).toContain("a delay is made only through needs:");
  });
});

describe("the Mechanic is told how a job is delayed", () => {
  it("in the change task, whenever the pick delays jobs, and only then", () => {
    expect(taskFor({ prompt: "Split it.", modification: { readyAfterMs: 0 } })).toBe("Split it.");
    expect(taskFor({ prompt: "Split it." })).toBe("Split it.");
    const task = taskFor({ prompt: "Delay lint.", modification: { readyAfterMs: 120_000 } });
    expect(task.startsWith("Delay lint.\n\n")).toBe(true);
    expect(task).toContain(DELAY_NOTE);
    expect(DELAY_NOTE).toContain("only by making it depend (`needs:`) on a short timer job");
    expect(DELAY_NOTE).toContain("Never put sleep, Start-Sleep or timeout inside a job that checks out the code or runs tests");
    expect(DELAY_NOTE).toContain("matrix calls of reusable workflows");
  });
});

async function build(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(options);
  roots.push(h.root);
  return h;
}

function withPrompts(into: TirionLaunch[]) {
  return ({ launcher }: { launcher: { launch: (l: TirionLaunch) => Promise<{ exitCode: number; stdout: string; stderr: string }> } }) => ({
    launcher: {
      launch: (launch: TirionLaunch) => {
        into.push(launch);
        return launcher.launch(launch);
      },
    },
  });
}

describe("the diff check runs right after the change, before the gate", () => {
  it("sends a sleep in a test job back to the Mechanic as a finding, and the gate only sees the fixed change", async () => {
    const launches: TirionLaunch[] = [];
    const h = await build({ flags: { sleep: true }, instrument: withPrompts(launches) });
    const record = await runExperiment(new Experiment(h.deps), h.runDir, "exp-001", () => h.store.load("exp-001"));
    expect(record.gate).toMatchObject({ passed: true, attempts: 2 });
    expect(record.gate?.findings).toEqual([`diff check: added a wait (sleep 120) inside a test job (oracle in ${TESTS_LINUX}); make a delay with needs: on a timer job`]);
    expect(record.change?.fixSessions).toEqual(["exp-001-fix-1"]);
    const fix = launches.find((l) => l.sessionId === "exp-001-fix-1")!;
    expect(fix.prompt).toContain("The pit-crew-gate check failed. Fix these findings and change nothing else:\n- diff check: added a wait (sleep 120)");
    expect(fix.prompt.startsWith(GROUND_RULES)).toBe(true);
    // The Inspector's own diff-clean check sees the fixed diff.
    expect(record.inspection?.checks.find((c) => c.name === "diff-clean")).toMatchObject({ pass: true });
    expect(record.verdict).toBe("KEPT");
  });
  it("blocks the change when the sleep is not taken out, without any run on GitHub's machines", async () => {
    const h = await build({ flags: { sleep: true, stubborn: true } });
    const record = await runExperiment(new Experiment(h.deps), h.runDir, "exp-001", () => h.store.load("exp-001"));
    expect(record.verdict).toBe("BLOCKED");
    expect(record.change?.fixSessions).toEqual(["exp-001-fix-1", "exp-001-fix-2"]);
    expect(h.gh.events().some((e) => e.startsWith("dispatch:"))).toBe(false);
  });
  it("gives the Mechanic the delay note in the change and in the fixes when the pick delays jobs", async () => {
    const launches: TirionLaunch[] = [];
    const h = await build({ flags: { sleep: true }, instrument: withPrompts(launches) });
    const pick = validatePick({ ...PICK, kind: "pipeline", db: "all", modification: { match: "lint|oracle", readyAfterMs: 120_000, delayVia: "needs" }, prompt: "Delay lint with a timer job." } as Pick);
    h.deps.analyst = { costUsd: 0, pick: async () => ({ pick, estimateMs: 1, baselineMs: 2 }) };
    await runExperiment(new Experiment(h.deps), h.runDir, "exp-001", () => h.store.load("exp-001"));
    const change = launches.find((l) => l.sessionId === "exp-001-change")!;
    expect(change.prompt.startsWith(GROUND_RULES)).toBe(true);
    expect(change.prompt).toContain(`Delay lint with a timer job.\n\n${DELAY_NOTE}`);
    expect(launches.find((l) => l.sessionId === "exp-001-fix-1")!.prompt).toContain(DELAY_NOTE);
    // A change that delays nothing gets no note.
    const plain: TirionLaunch[] = [];
    const g = await build({ instrument: withPrompts(plain) });
    await runExperiment(new Experiment(g.deps), g.runDir, "exp-001", () => g.store.load("exp-001"));
    expect(plain.find((l) => l.sessionId === "exp-001-change")!.prompt).not.toContain("timer job");
  });
});
