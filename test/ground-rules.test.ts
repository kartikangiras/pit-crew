import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { Experiment } from "../src/experiment.ts";
import { createHarness } from "../src/fakes/harness.ts";
import { GROUND_RULES, Mechanic, withGroundRules, type TirionLaunch } from "../src/mechanic.ts";
import { runExperiment } from "../src/workflow.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Runs a whole experiment and returns every prompt that reached the launcher, by session id. */
async function prompts(flags: Record<string, unknown>): Promise<Map<string, string>> {
  const seen = new Map<string, string>();
  const h = await createHarness({
    flags,
    instrument: ({ launcher }) => ({
      launcher: {
        launch: (launch: TirionLaunch) => {
          seen.set(launch.sessionId, launch.prompt);
          return launcher.launch(launch);
        },
      },
    }),
  });
  roots.push(h.root);
  await runExperiment(new Experiment(h.deps), h.runDir, "exp-001", () => h.store.load("exp-001"));
  return seen;
}

describe("the ground rules", () => {
  it("forbid commands and deletions, and allow reading", () => {
    expect(GROUND_RULES).toContain("no network and no installed packages");
    expect(GROUND_RULES).toContain("edit tools only");
    expect(GROUND_RULES).toContain("Do not run pnpm, npm, npx, node, git or any build, test, install or network command, and do not delete files");
    expect(GROUND_RULES).toContain("in the files the task needs (find them by reading and searching), and nothing else.");
    expect(GROUND_RULES).toContain("Read and search with the file tools rather than the shell.");
    expect(GROUND_RULES).toContain("If the shell is needed, use only plain read-only commands, with no $(...), backticks, eval, xargs or interpreters.");
    expect(GROUND_RULES).toContain("say which files you changed");
    expect(withGroundRules("Do X.")).toBe(`${GROUND_RULES}\n\nTask:\nDo X.`);
  });
  it("come in front of the change, the gate fix and the planted bug, which keep their session ids and their text", async () => {
    const seen = await prompts({ lintIssue: true });
    const change = seen.get("exp-001-change")!;
    const fix = [...seen].find(([id]) => id.startsWith("exp-001-fix-"))?.[1];
    const plant = [...seen].find(([id]) => id.startsWith("exp-001-plant"))?.[1];
    expect(change).toBeDefined();
    expect(fix).toBeDefined();
    expect(plant).toBeDefined();
    expect(change.startsWith(`${GROUND_RULES}\n\nTask:\nSplit the oracle job`)).toBe(true);
    expect(fix!.startsWith(`${GROUND_RULES}\n\nTask:\nThe pit-crew-gate check failed.`)).toBe(true);
    expect(plant!.startsWith(`${GROUND_RULES}\n\nTask:\nPlant this bug on this throwaway branch. Edit only `)).toBe(true);
    for (const [id, prompt] of seen) expect(prompt.startsWith(GROUND_RULES), id).toBe(true);
  });
});

describe("a Tirion refused a command", () => {
  it("still gives a clear problem", async () => {
    const message = "non-interactive prompt requested permission: NetCommand(pnpm install *)";
    let launches = 0;
    const mechanic = new Mechanic({ launch: async () => (launches++, { exitCode: 1, stdout: "", stderr: message }) }, { resultsDir: "/nonexistent-results" });
    const outcome = await mechanic.run({ sessionId: "exp-1-plant", prompt: "x", cwd: "c" });
    expect(outcome.ok).toBe(false);
    // The session is resumed once (see permission-resume.test.ts); a second refusal is final and keeps Tirion's words.
    expect(launches).toBe(2);
    expect(outcome.problem).toBe(`Tirion exited 1: ${message} (the permission policy refused a request again after the session was resumed once)`);
  });
});
