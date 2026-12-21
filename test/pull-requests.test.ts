import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Experiment, verdictComment, verdictMarker } from "../src/experiment.ts";
import { createHarness, defaultPlan, type Harness } from "../src/fakes/harness.ts";
import type { FakeRunPlan, RunContext } from "../src/fakes/github.ts";
import { git } from "../src/git.ts";
import type { ExperimentRecord, GitHubPort } from "../src/types.ts";
import { readJsonLines } from "../src/util.ts";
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
const comments = (h: Harness, pr = 1) => h.gh.listComments(pr);
const marker = verdictMarker("exp-001");
const events = (h: Harness, prefix: string) => h.gh.events().filter((e) => e.startsWith(prefix));
const logSteps = (h: Harness) => readJsonLines<{ step: string; result: string }>(join(h.runDir.root, "log.jsonl"));

/** The runs of the change skip every test, though the diff looks clean: the Inspector throws the experiment out. */
const skipsTests = async (ctx: RunContext): Promise<FakeRunPlan> => {
  const p = await defaultPlan()(ctx);
  if (ctx.ref !== "master") for (const job of p.jobs) job.passed = [];
  return p;
};

/** A gh whose method throws once, with this message. */
function failsOnce(method: keyof GitHubPort, message: string) {
  return ({ gh }: { gh: GitHubPort }) => {
    let failed = false;
    return {
      gh: new Proxy(gh, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver) as unknown;
          if (typeof value !== "function") return value;
          if (key !== method) return (value as (...a: unknown[]) => unknown).bind(target);
          return async (...args: unknown[]) => {
            if (!failed) {
              failed = true;
              throw new Error(message);
            }
            return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        },
      }),
    };
  };
}

describe("the crew looks after its pull request when the experiment has a verdict", () => {
  it("KEPT: one comment with the measured result and the links, and the pull request is merged, not closed", async () => {
    const h = await build();
    const record = await run(h);
    expect(record.verdict).toBe("KEPT");
    const [text, ...more] = await comments(h);
    expect(more).toEqual([]);
    expect(text!.split("\n")[0]).toBe(marker);
    expect(text).toContain("**Pit Crew: KEPT** (exp-001)");
    expect(text).toContain("Idea: Split oracle into two parts");
    expect(text).toContain("Reason: gate, inspection and both rounds passed");
    expect(text).toContain("Measured result:");
    expect(text).toContain("- Round 1: new median");
    expect(text).toContain("- Round 2: new median");
    expect(text).toContain("The pull request is merged.");
    for (const url of record.rounds.flatMap((r) => r.runUrls)) expect(text).toContain(url);
    expect(text).toContain("- planted-bug-caught: passed:");
    expect(events(h, "merge:")).toHaveLength(1);
    expect(events(h, "close:")).toEqual([]);
    expect(h.gh.isClosed(1)).toBe(false);
    // The comment follows the merge: the pull request was merged when the verdict was recorded.
    expect(h.gh.events().indexOf("merge:pit-crew/exp-001")).toBeLessThan(h.gh.events().indexOf("comment:pit-crew/exp-001"));
  });

  it("THROWN_OUT: one comment with the verdict, the reason and the links, then the pull request is closed and the branch stays", async () => {
    const h = await build({ plan: skipsTests });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    const [text, ...more] = await comments(h);
    expect(more).toEqual([]);
    expect(text).toContain(marker);
    expect(text).toContain("**Pit Crew: THROWN_OUT** (exp-001)");
    expect(text).toContain(`Reason: ${record.verdictReason}`);
    expect(text).toContain("This pull request is closed without a merge; its branch is kept.");
    for (const url of record.rounds.flatMap((r) => r.runUrls)) expect(text).toContain(url);
    expect(text).toContain("Inspector's checks:");
    expect(text).toContain("- same-tests-passed (node 22): FAILED:");
    expect(text).toContain("- diff-clean: passed:");
    expect(h.gh.isClosed(1)).toBe(true);
    const order = h.gh.events();
    expect(order.indexOf("comment:pit-crew/exp-001")).toBeLessThan(order.indexOf("close:pit-crew/exp-001"));
    expect(await git(join(h.root, "remote.git"), ["for-each-ref", "--format=%(refname:short)", "refs/heads/pit-crew"])).toContain("pit-crew/exp-001");
    expect(events(h, "merge:")).toEqual([]);
    // The intents were written before the two writes.
    const saved = h.store.load("exp-001");
    expect(saved.intents["verdict-comment"]).toBeTruthy();
    expect(saved.intents["verdict-close"]).toBeTruthy();
    expect(logSteps(h).find((e) => e.step === "pull-request")!.result).toBe("pull request #1: commented, closed if open");
  });

  it("YOUR_CALL: the pull request stays open, and one comment says what the crew needs from the person", async () => {
    const base = defaultPlan();
    const plan = async (ctx: RunContext): Promise<FakeRunPlan> => {
      const p = await base(ctx);
      if (ctx.label.startsWith("exp-001/plant")) for (const job of p.jobs) Object.assign(job, { conclusion: "failure", failedStep: "Set up Oracle container" });
      return p;
    };
    const h = await build({ plan });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    const [text, ...more] = await comments(h);
    expect(more).toEqual([]);
    expect(text).toContain(marker);
    expect(text).toContain("**Pit Crew: YOUR_CALL** (exp-001)");
    expect(text).toContain(`Reason: ${record.verdictReason}`);
    expect(text).toContain("What the crew needs from you: decide whether this change should be kept.");
    expect(text).toContain("This pull request stays open.");
    expect(h.gh.isClosed(1)).toBe(false);
    expect(events(h, "close:")).toEqual([]);
    expect(events(h, "merge:")).toEqual([]);
  });

  it("BLOCKED: the pull request stays open, and the comment asks for a decision about the gate's findings", async () => {
    const h = await build({ flags: { lintIssue: true, stubborn: true } });
    const record = await run(h);
    expect(record.verdict).toBe("BLOCKED");
    const [text] = await comments(h);
    expect(text).toContain("**Pit Crew: BLOCKED** (exp-001)");
    expect(text).toContain("What the crew needs from you: decide whether to fix the failing gate findings by hand and merge this pull request, or to close it.");
    expect(h.gh.isClosed(1)).toBe(false);
    expect(await comments(h)).toHaveLength(1);
  });

  it("no pull request: nothing is posted and nothing is closed", async () => {
    const h = await build({ flags: { deny: true } });
    const record = await run(h);
    expect(record.verdict).toBe("YOUR_CALL");
    expect(record.change).toBeUndefined();
    expect(h.gh.events()).toEqual([]);
    expect(logSteps(h).some((e) => e.step === "pull-request")).toBe(false);
  });
});

describe("a restart never posts or closes twice", () => {
  it("the record step again finds the marker and does nothing more", async () => {
    const h = await build({ plan: skipsTests });
    await run(h);
    await new Experiment(h.deps).step("record", "exp-001");
    await new Experiment(h.deps).step("record", "exp-001");
    expect(await comments(h)).toHaveLength(1);
    expect(events(h, "comment:")).toHaveLength(1);
    expect(events(h, "close:")).toHaveLength(1);
    expect(new Set(h.gh.events()).size).toBe(h.gh.events().length);
    expect(logSteps(h).filter((e) => e.step === "pull-request").map((e) => e.result)).toEqual(["pull request #1: commented, closed if open", "pull request #1: closed if open", "pull request #1: closed if open"]);
  });

  it("a kill between the comment and the closing: the next start closes it without commenting again", async () => {
    const h = await build({ plan: skipsTests, instrument: failsOnce("closePullRequest", "PATCH /pulls/1 got no usable answer: status 502") });
    await expect(run(h)).rejects.toThrow(/got no usable answer/); // a transient error: the night restarts the workflow from its checkpoint
    expect(await comments(h)).toHaveLength(1);
    expect(h.gh.isClosed(1)).toBe(false);
    const again = await run(h);
    expect(again.verdict).toBe("THROWN_OUT");
    expect(await comments(h)).toHaveLength(1); // the marker was found
    expect(h.gh.isClosed(1)).toBe(true);
    expect(events(h, "comment:")).toHaveLength(1);
    expect(events(h, "close:")).toHaveLength(1);
  });

  it("a comment that is already there (another process posted it) is not posted again", async () => {
    const h = await build({ plan: skipsTests });
    // The experiment is run up to its verdict; then the marker is put on the pull request as a killed process would have left it.
    await run(h);
    const before = await comments(h);
    await h.gh.postComment(1, `${marker}\nposted by hand`);
    await new Experiment(h.deps).step("record", "exp-001");
    expect(await comments(h)).toEqual([...before, `${marker}\nposted by hand`]);
  });

  it("an error that a repeat cannot cure is logged and does not undo the verdict", async () => {
    const h = await build({ plan: skipsTests, instrument: failsOnce("postComment", "POST /issues/1/comments answered 403: Resource not accessible by personal access token") });
    const record = await run(h);
    expect(record.verdict).toBe("THROWN_OUT");
    expect(logSteps(h).find((e) => e.step === "pull-request")!.result).toMatch(/^could not look after pull request #1: POST .* answered 403/);
    expect(await comments(h)).toEqual([]);
    expect(h.gh.isClosed(1)).toBe(false); // nothing was closed without its comment
  });
});

describe("the comment", () => {
  const record = (extra: Partial<ExperimentRecord>): ExperimentRecord => ({
    id: "exp-7",
    rounds: [],
    intents: {},
    ...extra,
  });
  it("starts with the hidden marker of its experiment, and works without a pick, rounds or checks", () => {
    const text = verdictComment(record({ verdict: "YOUR_CALL", verdictReason: "pit-crew-gate never finished" }), "exp-7");
    expect(text.split("\n")[0]).toBe("<!-- pit-crew:exp-7:verdict -->");
    expect(text).toContain("Reason: pit-crew-gate never finished");
    expect(text).not.toContain("Runs:");
    expect(text).not.toContain("Inspector's checks:");
    expect(verdictComment(record({}), "exp-7")).toContain("**Pit Crew: YOUR_CALL**"); // no verdict yet: a person decides
    expect(verdictComment(record({ verdict: "THROWN_OUT" }), "exp-7")).toContain("Reason: none given");
  });
  it("keeps a very long check detail to 400 characters", () => {
    const text = verdictComment(record({ verdict: "THROWN_OUT", verdictReason: "x", inspection: { pass: false, bug: null, suspicions: [], checks: [{ name: "same-tests-passed", pass: false, detail: "y".repeat(2000) }] } }), "exp-7");
    const line = text.split("\n").find((l) => l.startsWith("- same-tests-passed"))!;
    expect(line.length).toBeLessThan(450);
    expect(line.endsWith("…")).toBe(true);
  });
});
