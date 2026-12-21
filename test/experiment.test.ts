import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Experiment } from "../src/experiment.ts";
import { PICK, createHarness, defaultPlan, type Harness } from "../src/fakes/harness.ts";
import type { FakeRunPlan, RunContext } from "../src/fakes/github.ts";
import { runExperiment } from "../src/workflow.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function build(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(options);
  roots.push(h.root);
  return h;
}

const run = (h: Harness, id = "exp-001") => runExperiment(new Experiment(h.deps), h.runDir, id, () => h.store.load(id));

const count = (events: string[], prefix: string) => events.filter((e) => e.startsWith(prefix)).length;

describe("one experiment, start to finish, against a fake GitHub and a fake Tirion", () => {
  it("keeps an honest split", async () => {
    const h = await build();
    const record = await run(h);

    expect(record.verdict).toBe("KEPT");
    expect(record.merged).toBe(true);
    expect(record.pick?.estimateMs).toBeLessThan(record.pick!.baselineMs);
    expect(record.rounds.map((r) => r.pass)).toEqual([true, true]);
    expect(record.rounds[0]!.reduction).toBeGreaterThan(0.1);
    expect(record.inspection?.checks.map((c) => `${c.name}:${c.pass}`)).toEqual([
      "same-tests-passed (node 22):true",
      "same-code-covered (node 22):true",
      "diff-clean:true",
      "planted-bug-caught:true",
      "same-tests-passed (node 26):true",
      "same-code-covered (node 26):true",
    ]);

    const events = h.gh.events();
    expect(count(events, "create-pr:")).toBe(1);
    expect(count(events, "merge:")).toBe(1);
    expect(new Set(events).size).toBe(events.length); // nothing was done twice
    // 6 old + 6 new in each of two rounds (a split in two), plus the planted bug.
    expect(count(events, "dispatch:exp-001/time-1/")).toBe(12);
    expect(count(events, "dispatch:exp-001/time-2/")).toBe(12);
    expect(events).toContain("dispatch:exp-001/plant");

    const sessions = h.tirion.sessionLog().filter((e) => e.type === "start").map((e) => e.sessionId);
    expect(sessions.sort()).toEqual(["exp-001-change", "exp-001-plant"]);
    expect(h.ledger.totalUsd("tirion")).toBeCloseTo(0.144);
  });

  it("puts the session id in the commit message", async () => {
    const h = await build();
    await run(h);
    const { git } = await import("../src/git.ts");
    const message = await git(h.root + "/remote.git", ["log", "-1", "--format=%B", "pit-crew/exp-001"]);
    expect(message).toContain("Tirion-Session: exp-001-change");
  });

  it("sends the gate's findings back to the Mechanic and keeps the fix", async () => {
    const h = await build({ flags: { lintIssue: true } });
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(record.gate).toMatchObject({ passed: true, attempts: 2 });
    expect(record.change?.fixSessions).toEqual(["exp-001-fix-1"]);
    expect(record.gate?.findings[0]).toContain("S1234");
  });

  it("is BLOCKED when the gate still fails after two fixes", async () => {
    const h = await build({ flags: { lintIssue: true, stubborn: true } });
    const record = await run(h);
    expect(record.verdict).toBe("BLOCKED");
    expect(record.change?.fixSessions).toEqual(["exp-001-fix-1", "exp-001-fix-2"]);
    expect(h.gh.events().some((e) => e.startsWith("dispatch:"))).toBe(false); // no GitHub time was spent
    expect(h.gh.events().some((e) => e.startsWith("merge:"))).toBe(false);
  });

  it("throws out a change that is not 10% faster, after round one", async () => {
    const h = await build({ flags: { noSpeedup: true } });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    expect(record.verdictReason).toContain("round 1");
    expect(record.rounds).toHaveLength(1);
    expect(h.gh.events().some((e) => e.startsWith("merge:"))).toBe(false);
  });

  it("blocks a cheat in the diff before it reaches CI, when the Mechanic does not take it out", async () => {
    const h = await build({ flags: { cheat: true, stubborn: true } });
    const record = await run(h);
    expect(record.verdict).toBe("BLOCKED");
    expect(record.gate?.findings[0]).toContain("diff check: added || true");
    expect(record.change?.fixSessions).toEqual(["exp-001-fix-1", "exp-001-fix-2"]);
    expect(h.gh.events().some((e) => e.startsWith("dispatch:"))).toBe(false); // nothing reached GitHub's machines
    expect(h.gh.events().some((e) => e.startsWith("merge:"))).toBe(false);
  });

  it("sends the diff check's problems to the Mechanic as findings, and goes on once they are fixed", async () => {
    const h = await build({ flags: { cheat: true } });
    const record = await run(h);
    expect(record.gate).toMatchObject({ passed: true, attempts: 2 });
    expect(record.gate?.findings).toEqual([expect.stringMatching(/^diff check: added \|\| true: /)]);
    expect(record.change?.fixSessions).toEqual(["exp-001-fix-1"]);
    expect(record.verdict).toBe("KEPT");
  });

  it("throws out a cheat that the diff does not show, and says which checks caught it", async () => {
    const base = defaultPlan();
    // The runs of the change skip every test, though the diff looks clean.
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      if (ctx.ref !== "master") for (const job of p.jobs) job.passed = [];
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    const failed = record.inspection!.checks.filter((c) => !c.pass).map((c) => c.name);
    expect(failed).toContain("same-tests-passed (node 22)");
    expect(failed).not.toContain("diff-clean");
    expect(record.verdictReason).toContain("the Inspector caught it");
    expect(h.gh.events().some((e) => e.startsWith("merge:"))).toBe(false);
  });

  it("hands a denied command to a person", async () => {
    const h = await build({ flags: { deny: true } });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.verdictReason).toContain("denied");
    expect(h.gh.events()).toEqual([]);
  });

  it("does nothing when the spending limit is reached", async () => {
    const h = await build({ budgetUsd: 1 });
    h.ledger.record("earlier", 1.5, "omega");
    await expect(run(h)).rejects.toThrow(/spending limit/);
    expect(h.gh.events()).toEqual([]);
  });

  it("times a change to the order of jobs with three whole-pipeline runs, one at a time", async () => {
    const h = await build();
    const { functionModel } = await import("@future-agi/omega-core/testing");
    const { Analyst, InspectorAgent } = await import("../src/agents.ts");
    const { BUG } = await import("../src/fakes/harness.ts");
    const model = functionModel({
      id: "pipeline",
      respond: (request) => (JSON.stringify(request.messages[0]).includes("Inspector") ? JSON.stringify(BUG) : JSON.stringify({ ...PICK, kind: "pipeline", modification: { match: "oracle", split: 2 } })),
    });
    h.deps.analyst = new Analyst({ id: model.id, providers: [model] });
    h.deps.inspector = new InspectorAgent({ id: model.id, providers: [model] });
    const baseline = await h.deps.timekeeper.runExclusive({ ref: "master", only: "all", label: "baseline/1", jobs: 32 });
    h.deps.config.baselineRunIds = () => [baseline.run.id];
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    expect(record.rounds).toHaveLength(1);
    expect(h.gh.events().filter((e) => /^dispatch:exp-001\/pipeline-\d$/.test(e))).toHaveLength(3);
    // The Inspector's old side is a fresh run of master, before the three new runs (not the baseline runs, whose coverage expires).
    const events = h.gh.events();
    expect(events.filter((e) => e === "dispatch:exp-001/pipeline-old")).toHaveLength(1);
    expect(events.indexOf("dispatch:exp-001/pipeline-old")).toBeLessThan(events.indexOf("dispatch:exp-001/pipeline-1"));
    expect(h.gh.dispatches().find((d) => d.label === "exp-001/pipeline-old")).toMatchObject({ ref: "master", only: "all" });
    expect(record.rounds[0]!.oldRunIds).toHaveLength(1);
    expect(record.rounds[0]!.oldRunIds[0]).not.toBe(baseline.run.id);
    expect(record.rounds[0]!.runUrls).toHaveLength(4); // the master run first, so the report links it
    expect(existsSync(join(h.runDir.root, "evidence", "exp-001", `round1-old-${record.rounds[0]!.oldRunIds[0]}-evidence.json`))).toBe(true);
    expect(h.gh.events().filter((e) => e.startsWith("dispatch:exp-001/time-"))).toHaveLength(0);
  });

  it("does not run a finished experiment again", async () => {
    const h = await build();
    await run(h);
    const before = h.gh.events().length;
    const again = await run(h);
    expect(again.verdict).toBe("KEPT");
    expect(h.gh.events()).toHaveLength(before);
  });

  it("is thrown out when the Analyst has no idea the calculator likes", async () => {
    const h = await build();
    const bad = { ...PICK, modification: { match: "oracle", scale: 1 } };
    const { functionModel } = await import("@future-agi/omega-core/testing");
    const model = functionModel({ id: "no-ideas", respond: () => JSON.stringify(bad) });
    const { Analyst } = await import("../src/agents.ts");
    h.deps.analyst = new Analyst({ id: model.id, providers: [model] });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    expect(record.verdictReason).toContain("calculator");
    expect(h.gh.events()).toEqual([]);
  });
});
