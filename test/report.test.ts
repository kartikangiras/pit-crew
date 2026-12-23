import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Analyst, REPORTER_MAX_OUTPUT_TOKENS, Reporter, callAgent, ideaKey, modelFromEnv, repeatProblem, validatePick, type AnalystContext, type ReportSource, type TriedIdea } from "../src/agents.ts";
import { PICK, jobTable } from "../src/fakes/harness.ts";
import { saveNight, type FinalRecord, type NightState } from "../src/night-state.ts";
import { gatherFacts, headline, numbersIn, plainReport, reportProblems, writeMorning } from "../src/report.ts";
import { CostLedger, RunDir } from "../src/store.ts";
import { TransientError, isTransient } from "../src/transient.ts";
import type { ExperimentRecord, Pick } from "../src/types.ts";
import { writeJsonAtomic } from "../src/util.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A night on disk: a kept experiment, one thrown out, one that needs a person, and the end-of-night result. */
function night(options: { final?: Partial<FinalRecord> | null; fatal?: string } = {}) {
  const runsRoot = mkdtempSync(join(tmpdir(), "pitcrew-report-"));
  roots.push(runsRoot);
  const dir = join(runsRoot, "2026-12-16");
  const runDir = new RunDir(dir);
  const pick = (idea: string) => ({ pick: { ...PICK, idea } as Pick, estimateMs: 500_000, baselineMs: 700_000 });
  const records: Record<string, Partial<ExperimentRecord>> = {
    "exp-20261216-010000": {
      pick: pick("Split oracle into two parts"),
      verdict: "KEPT",
      verdictReason: "gate, inspection and both rounds passed",
      change: { branch: "b", sessionId: "s", fixSessions: [], pr: { number: 7, url: "https://github.example/pull/7", head: "b", base: "master", merged: true } },
      rounds: [{ round: 1, pass: true, reason: "r", cpu: null, oldMedianMs: 1, newMedianMs: 1, reduction: 0.3, calculatorFaster: true, runUrls: ["https://github.example/runs/11"], oldRunIds: [], newRunIds: [] }],
      inspection: { pass: true, checks: [{ name: "same-tests-passed", pass: true, detail: "all 3165 tests passed" }], bug: null, suspicions: [] },
    },
    "exp-20261216-020000": { pick: pick("Split sap into two parts"), verdict: "THROWN_OUT", verdictReason: "only 4.0% lower on CPU-A (10% needed)" },
    "exp-20261216-030000": { pick: pick("Split mssql into two parts"), verdict: "YOUR_CALL", verdictReason: "pit-crew-gate never finished" },
    "exp-20261216-040000": { verdict: "BLOCKED", verdictReason: "pit-crew-gate still failing after 2 fixes" },
  };
  for (const [id, body] of Object.entries(records)) writeJsonAtomic(runDir.experimentFile(id), { id, rounds: [], intents: {}, ...body });
  const state: NightState = {
    date: "2026-12-16",
    spec: "hours:8",
    startedAt: "2026-12-16T01:00:00.000Z",
    endsAt: "2026-12-16T09:00:00.000Z",
    budgetUsd: 15,
    experiments: [...Object.keys(records).map((id) => ({ id, date: "2026-12-16" })), { id: "exp-missing", date: "2026-12-16" }],
    stopReason: "time is up",
    ...(options.fatal ? { fatal: options.fatal } : {}),
  };
  saveNight(dir, state);
  if (options.final !== null) {
    const final: FinalRecord = {
      ranAt: "x",
      skipped: false,
      keptIds: ["exp-20261216-010000"],
      beforeMs: 747_000,
      afterMs: 605_000,
      worstWaitMs: 2000,
      keep: true,
      reason: "no long job waited and the median beats the baseline; 3 of 3 runs usable",
      runs: [{ url: "https://github.example/runs/21", id: 21, conclusion: "success", usable: true, stageMs: 605_000 }, { url: "https://github.example/runs/22", id: 22, conclusion: "failure", usable: false, stageMs: null }],
      ...options.final,
    };
    writeJsonAtomic(join(dir, "final.json"), final);
  }
  const ledger = new CostLedger(runDir, 15);
  ledger.record("exp-20261216-010000/change", 0.5, "tirion");
  ledger.record("exp-20261216-010000/analyst", 0.25, "omega");
  return { runsRoot, dir, state, ledger };
}

describe("the facts and the plain report", () => {
  it("come from the saved files, with the headline, each experiment, links, what needs a person, what was thrown out, and spending", () => {
    const n = night({ fatal: "exp-x: answered 403" });
    const facts = gatherFacts(n.runsRoot, n.dir, n.state, 747_000);
    expect(facts.experiments.map((e) => e.id)).toEqual(["exp-20261216-010000", "exp-20261216-020000", "exp-20261216-030000", "exp-20261216-040000"]); // the one with no record is skipped
    expect(facts.spend).toEqual({ omegaUsd: 0.25, tirionUsd: 0.5, totalUsd: 0.75, budgetUsd: 15 });
    const report = plainReport(facts);
    expect(report).toContain("Stage time: 12m27s before, 10m05s after.");
    expect(report).toContain("### exp-20261216-010000: KEPT");
    expect(report).toContain("- Pull request: https://github.example/pull/7");
    expect(report).toContain("- Run: https://github.example/runs/11");
    expect(report).toContain("- Inspector check same-tests-passed: passed: all 3165 tests passed");
    expect(report).toContain("calculator 700s to 500s");
    expect(report).toContain("Longest wait of an Oracle or SAP job: 2s (limit 25s).");
    expect(report).toContain("https://github.example/runs/22 failure (no usable result)");
    expect(report).toMatch(/## Needs you \(YOUR CALL\)\n\n- exp-20261216-030000: YOUR_CALL: pit-crew-gate never finished\n- exp-20261216-040000: BLOCKED: pit-crew-gate still failing after 2 fixes\n- The night stopped on an error/);
    expect(report).toContain("- exp-20261216-020000 (Split sap into two parts): only 4.0% lower on CPU-A (10% needed)");
    expect(report).toContain("Omega $0.25, Tirion $0.50, together $0.75 of the $15.00 limit");
    expect(report).toContain("Stopped because: time is up.");
    expect(report).toContain("- Idea: none picked");
  });
  it("says what it can when nothing was kept, when there is no usable run, and when the night never got to its end", () => {
    const skipped = night({ final: { skipped: true, keptIds: [], afterMs: null, keep: null } });
    const facts = gatherFacts(skipped.runsRoot, skipped.dir, skipped.state, 747_000);
    expect(headline(facts)).toBe("Nothing was kept tonight, so the stage time stays at 12m27s, the baseline; the end-of-night runs were skipped.");
    const unusable = gatherFacts(skipped.runsRoot, skipped.dir, skipped.state, 747_000);
    unusable.final = { ...unusable.final!, skipped: false, reason: "none usable" };
    expect(headline(unusable)).toBe("Stage time: 12m27s before; no end-of-night run gave a usable time (none usable).");
    expect(plainReport(unusable)).toContain("- End-of-night comparison: none usable");
    const never = night({ final: null });
    expect(headline(gatherFacts(never.runsRoot, never.dir, never.state, 747_000))).toBe("The night did not reach its end-of-night comparison; the stage time stays at 12m27s, the baseline.");
  });
  it("says that nothing needs a person, and that nothing ran or was thrown out", () => {
    const n = night({ final: null });
    const facts = gatherFacts(n.runsRoot, n.dir, { ...n.state, experiments: [] }, 747_000);
    const report = plainReport(facts);
    expect(report).toContain("No experiment ran.");
    expect(report).toContain("Nothing needs you.");
    expect(report).toContain("Nothing was thrown out.");
  });
});

describe("numbers in a report", () => {
  it("are read by hand: digits with one decimal part", () => {
    expect(numbersIn("12m27s, $0.75 of $15.00; node 22 and 26.04.1 on 2026-12-16; v1. end 5.")).toEqual(["12", "27", "0.75", "15.00", "22", "26.04", "1", "2026", "12", "16", "1", "5"]);
    expect(numbersIn("no digits")).toEqual([]);
  });
  it("must all be in the facts, with the headline, every experiment and every link", () => {
    const n = night();
    const facts = gatherFacts(n.runsRoot, n.dir, n.state, 747_000);
    const good = plainReport(facts);
    expect(reportProblems(good, facts)).toEqual([]);
    expect(reportProblems(`${good}\nWe saved 99 minutes.`, facts)[0]).toBe("these numbers are in no record: 99");
    const noLink = good.replace("https://github.example/pull/7", "").replaceAll("exp-20261216-020000", "an experiment");
    expect(reportProblems(noLink, facts)).toEqual(expect.arrayContaining(["the link https://github.example/pull/7 of exp-20261216-010000 is missing", "experiment exp-20261216-020000 is missing"]));
    expect(reportProblems(good.replace(headline(facts), "Faster."), facts)[0]).toContain("the headline is missing");
  });
});

describe("the morning report", () => {
  const log = (messages: string[]) => (message: string) => void messages.push(message);

  it("is what the Reporter wrote when every number is in the records, and its cost is counted once", async () => {
    const n = night();
    const facts = plainReport(gatherFacts(n.runsRoot, n.dir, n.state, 747_000));
    const seen: string[] = [];
    const reporter: ReportSource = { costUsd: 0, write: async (text) => ((reporter.costUsd += 0.125), seen.push(text), `${text}\nA good night.`) };
    const messages: string[] = [];
    const result = await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter, ledger: n.ledger, overBudget: false, log: log(messages) });
    expect(result.source).toBe("model");
    expect(readFileSync(join(n.dir, "morning.md"), "utf8")).toBe(`${facts}\nA good night.\n`);
    expect(seen[0]).toBe(facts);
    expect(n.ledger.totalUsd("omega")).toBeCloseTo(0.375);
    await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter, ledger: n.ledger, overBudget: false, log: log(messages) });
    expect(n.ledger.totalUsd("omega")).toBeCloseTo(0.375); // the same key: replaced, not added
    expect(messages).toEqual([]);
  });
  it("asks once more with what was wrong, and writes the plain report when the second try is no better", async () => {
    const n = night();
    const prompts: (string | undefined)[] = [];
    const reporter: ReportSource = { costUsd: 0, write: async (_facts, problem) => (prompts.push(problem), "Saved 4242 minutes.") };
    const messages: string[] = [];
    const result = await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter, ledger: n.ledger, overBudget: false, log: log(messages) });
    expect(result.source).toBe("plain");
    expect(prompts[0]).toBeUndefined();
    expect(prompts[1]).toContain("these numbers are in no record: 4242");
    expect(messages[0]).toContain("the Reporter's report was refused");
    expect(readFileSync(join(n.dir, "morning.md"), "utf8")).not.toContain("4242");
    // What the Reporter wrote is kept beside the plain report, with the reasons, so a person can see why it was refused.
    const refused = readFileSync(join(n.dir, "morning.refused.md"), "utf8");
    expect(refused.startsWith("Refused because: these numbers are in no record: 4242")).toBe(true);
    expect(refused).toContain("Saved 4242 minutes.");
  });
  it("keeps a report that stopped part-way (a link missing) as morning.refused.md, and writes the plain one", async () => {
    const n = night();
    const facts = plainReport(gatherFacts(n.runsRoot, n.dir, n.state, 747_000));
    const cut = facts.slice(0, Math.floor(facts.length / 2)); // the text stops mid-way, as at an output limit
    const reporter: ReportSource = { costUsd: 0, write: async () => cut };
    const result = await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter, ledger: n.ledger, overBudget: false, log: () => {} });
    expect(result.source).toBe("plain");
    const refused = readFileSync(join(n.dir, "morning.refused.md"), "utf8");
    expect(refused).toMatch(/^Refused because: .*(is missing)/);
    expect(refused.trimEnd().endsWith(cut.trimEnd())).toBe(true);
    expect(readFileSync(join(n.dir, "morning.md"), "utf8")).toBe(`${facts.trimEnd()}\n`);
  });
  it("writes no morning.refused.md when the report is accepted or the model call fails", async () => {
    const n = night();
    const facts = plainReport(gatherFacts(n.runsRoot, n.dir, n.state, 747_000));
    await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter: { costUsd: 0, write: async () => facts }, ledger: n.ledger, overBudget: false, log: () => {} });
    await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter: { costUsd: 0, write: async () => Promise.reject(new Error("overloaded")) }, ledger: n.ledger, overBudget: false, log: () => {} });
    expect(existsSync(join(n.dir, "morning.refused.md"))).toBe(false);
  });
  it("accepts the second try when it is right", async () => {
    const n = night();
    let calls = 0;
    const reporter: ReportSource = {
      costUsd: 0,
      write: async (facts) => (++calls === 1 ? "no" : facts),
    };
    expect((await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter, ledger: n.ledger, overBudget: false, log: () => {} })).source).toBe("model");
    expect(calls).toBe(2);
  });
  it("is the plain report when the model call fails or the spending limit is reached, and when there is no Reporter", async () => {
    const n = night();
    const messages: string[] = [];
    const broken: ReportSource = { costUsd: 0, write: async () => Promise.reject(new Error("overloaded")) };
    expect((await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter: broken, ledger: n.ledger, overBudget: false, log: log(messages) })).source).toBe("plain");
    expect(messages).toEqual(["the Reporter's model call failed (overloaded); writing the plain report"]);
    const fine: ReportSource = { costUsd: 0, write: async () => Promise.reject(new Error("never called")) };
    expect((await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter: fine, ledger: n.ledger, overBudget: true, log: log(messages) })).source).toBe("plain");
    expect(messages[1]).toContain("the spending limit is reached");
    expect((await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, ledger: n.ledger, overBudget: false, log: () => {} })).source).toBe("plain");
    mkdirSync(join(n.runsRoot, "empty"));
    await expect(writeMorning({ runsRoot: n.runsRoot, dir: join(n.runsRoot, "empty"), baselineMs: 1, ledger: n.ledger, overBudget: false, log: () => {} })).rejects.toThrow(/no night in/);
  });
  it("is written by the real Reporter agent from a model's answer", async () => {
    const n = night();
    const facts = plainReport(gatherFacts(n.runsRoot, n.dir, n.state, 747_000));
    let system = "";
    let user = "";
    const model = functionModel({
      id: "fake-reporter",
      respond: (request) => {
        system = JSON.stringify(request.messages[0]);
        user = JSON.stringify(request.messages);
        return facts;
      },
    });
    const reporter = new Reporter({ id: model.id, providers: [model] });
    expect(await reporter.write(facts, "a number was wrong")).toBe(facts);
    expect(system).toContain("Reporter");
    expect(user).toContain("FACTS:");
    expect(user).toContain("Your last report was refused: a number was wrong");
    expect(reporter.costUsd).toBeGreaterThanOrEqual(0);
    writeFileSync(join(n.dir, "x"), "");
  });
  it("gives the Reporter's call an explicit output allowance, and the others none", async () => {
    const allowances: (number | undefined)[] = [];
    const model = functionModel({
      id: "fake-allowance",
      respond: (request) => {
        allowances.push(request.maxOutputTokens);
        return "A report.";
      },
    });
    const reporter = new Reporter({ id: model.id, providers: [model] });
    expect(await reporter.write("FACTS")).toBe("A report.");
    expect(allowances).toEqual([REPORTER_MAX_OUTPUT_TOKENS]);
    expect(REPORTER_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(16_000);
    expect(reporter.costUsd).toBeGreaterThanOrEqual(0); // the cost is still tracked
    await callAgent({ id: model.id, providers: [model] }, { name: "Plain", instructions: "x" }, "hi");
    expect(allowances[1]).toBeUndefined();
  });
});

/** A fake Anthropic Messages endpoint: keeps each request body and answers `text`, stopped for `stopReason`. */
function fakeAnthropic(text: string, stopReason: "end_turn" | "max_tokens") {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const message = { id: "msg_1", type: "message", role: "assistant", model: "x", content: [{ type: "text", text }], stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 10 } };
    if (body.stream !== true) return new Response(JSON.stringify(message), { status: 200, headers: { "content-type": "application/json" } });
    const events: [string, unknown][] = [
      ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 50, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    return new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

describe("the Reporter's output allowance through Omega's own runAgent", () => {
  const env = { OMEGA_MODEL: "anthropic:claude-sonnet-5-5", ANTHROPIC_API_KEY: "test-key" } as NodeJS.ProcessEnv;

  it("sends max_tokens 32000 to the provider for the Reporter, and 4096 as before for the other agents", async () => {
    const fake = fakeAnthropic("A report.", "end_turn");
    const model = modelFromEnv(env, { fetch: fake.fetchImpl });
    const reporter = new Reporter(model);
    expect(await reporter.write("FACTS")).toBe("A report.");
    expect(fake.bodies[0]?.max_tokens).toBe(REPORTER_MAX_OUTPUT_TOKENS);
    expect(reporter.cutNote).toBeUndefined();
    expect(reporter.costUsd).toBeGreaterThan(0);
    await callAgent(model, { name: "Plain", instructions: "x" }, "hi");
    expect(fake.bodies[1]?.max_tokens).toBe(4096);
  });

  it("says the answer was cut at the output limit when the provider stopped it there", async () => {
    const fake = fakeAnthropic("# Morning report\nThe first experiment, and then the", "max_tokens");
    const reporter = new Reporter(modelFromEnv(env, { fetch: fake.fetchImpl }));
    expect(await reporter.write("FACTS")).toContain("and then the");
    expect(reporter.cutNote).toBe(`the Reporter's answer was cut at the output limit of ${REPORTER_MAX_OUTPUT_TOKENS} tokens`);
  });

  it("keeps a cut answer refused, with the cut named in the log and in morning.refused.md", async () => {
    const n = night();
    const messages: string[] = [];
    const cut = "the Reporter's answer was cut at the output limit of 32000 tokens";
    const reporter: ReportSource = { costUsd: 0, cutNote: cut, write: async () => "# Morning report\nIt stopped part-way and the" };
    const result = await writeMorning({ runsRoot: n.runsRoot, dir: n.dir, baselineMs: 747_000, reporter, ledger: n.ledger, overBudget: false, log: (message) => void messages.push(message) });
    expect(result.source).toBe("plain");
    expect(messages.join("\n")).toContain(`was refused (${cut}; `);
    expect(readFileSync(join(n.dir, "morning.refused.md"), "utf8")).toContain(`Refused because: ${cut}; `);
  });
});

describe("the Analyst and ideas that were tried", () => {
  const tried: TriedIdea[] = [
    { idea: "Split oracle into two parts", key: ideaKey(validatePick({ ...PICK } as Pick)), verdict: "KEPT", reason: "faster" },
    { idea: "Split SAP in two", key: "job:sap:split2:scale1:duration:ready0", verdict: "THROWN_OUT", reason: "only 4% lower" },
  ];
  const pickOf = (idea: string, extra: Partial<Pick> = {}): Pick => validatePick({ ...PICK, idea, ...extra } as Pick);

  it("recognises the same change in other words, and the same words for another change", () => {
    expect(ideaKey(pickOf("x"))).toBe("job:oracle:split2:scale1:duration:ready0");
    expect(ideaKey({ ...pickOf("x"), kind: "pipeline", db: "all", modification: { match: "oracle|sap", readyAfterMs: 5000 } })).toBe("pipeline:all:split1:scale1:duration:ready5000:oracle|sap");
    expect(ideaKey({ ...PICK, modification: undefined } as unknown as Pick)).toContain("job:oracle:split1");
  });
  it("never offers a kept idea again, and a thrown-out one only with a stated difference", () => {
    expect(repeatProblem(pickOf("Brand new", { db: "mssql" }), tried)).toBeNull();
    expect(repeatProblem(pickOf("Oracle: split in TWO parts!"), tried)).toContain("was already kept");
    const sap = pickOf("Something about sap", { db: "sap" });
    expect(repeatProblem(sap, tried)).toContain("which ended THROWN_OUT: only 4% lower");
    expect(repeatProblem({ ...sap, different: "short" }, tried)).toContain("Pick another idea");
    expect(repeatProblem({ ...sap, different: "this time the start-up is cached" }, tried)).toBeNull();
    expect(repeatProblem(pickOf("split SAP in two", { db: "mssql" }), tried)).toContain("THROWN_OUT");
  });
  it("sends the model back when it offers a thrown-out idea without saying what is different, and accepts the same idea with a reason", async () => {
    const requests: string[] = [];
    const answers = [
      { ...PICK, idea: "Split SAP in two", db: "sap" },
      { ...PICK, idea: "Split SAP in two", db: "sap", different: "the setup is cached now, so a part starts in half a minute" },
    ];
    const model = functionModel({
      id: "fake-analyst",
      respond: (request) => {
        requests.push(JSON.stringify(request.messages));
        return JSON.stringify(answers.shift());
      },
    });
    const context: AnalystContext = { jobs: jobTable(), backlog: ["x"], history: ["Split SAP in two: THROWN_OUT (only 4% lower)"], tried };
    const pitch = await new Analyst({ id: model.id, providers: [model] }).pick(context);
    expect(pitch?.pick.different).toContain("cached");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("which ended THROWN_OUT");
    // Two refusals in a row: no idea.
    const stubborn = functionModel({ id: "fake-stubborn", respond: () => JSON.stringify({ ...PICK, idea: "Split SAP in two", db: "sap" }) });
    expect(await new Analyst({ id: stubborn.id, providers: [stubborn] }).pick(context)).toBeNull();
  });
});

describe("which errors are worth a restart", () => {
  it("are the connection, GitHub's 5xx, a rate limit and Tirion's 75; nothing else", () => {
    for (const text of [
      "connect ECONNRESET 140.82.112.5:443",
      "fetch failed",
      "read ETIMEDOUT",
      "getaddrinfo EAI_AGAIN api.github.com",
      "GET /actions/runs failed after 6 attempt(s): rate limited (status 403); asked to wait 30s",
      "GET /actions/runs failed after 6 attempt(s): status 503",
      "POST /pulls answered 502: bad gateway",
      "POST /dispatches got no usable answer: status 500",
      "Tirion exited 75 (the model connection was lost) 3 times",
      "git push failed: fatal: unable to access: Could not resolve host: github.com",
      "git push failed: the remote end hung up unexpectedly",
    ]) {
      expect(isTransient(new Error(text)), text).toBe(true);
    }
    for (const text of [
      "POST /pulls answered 403: Resource not accessible by personal access token",
      "GET /x answered 401: Bad credentials",
      "answered 404: Not Found",
      "OMEGA_MODEL is not set",
      "port 5000 is in use",
      "git push failed: Permission to kartikangiras/typeorm.git denied",
    ]) {
      expect(isTransient(new Error(text)), text).toBe(false);
    }
    expect(isTransient(new TransientError("x"))).toBe(true);
    expect(isTransient("plain string ECONNRESET")).toBe(true);
    const withCause = new Error("fetch gave up", { cause: { code: "ECONNRESET" } });
    expect(isTransient(withCause)).toBe(true);
    expect(isTransient(new Error("fetch gave up", { cause: {} }))).toBe(false);
  });
});
