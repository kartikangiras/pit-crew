import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { Experiment } from "../src/experiment.ts";
import { createHarness } from "../src/fakes/harness.ts";
import { runExperiment } from "../src/workflow.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("a gate that stays pending without having started", () => {
  it("logs the notice once per pull request and changes neither state nor verdict", async () => {
    const h = await createHarness({
      instrument: ({ gh }) => ({
        gh: new Proxy(gh, {
          get(target, key, receiver) {
            if (key !== "getGate") return Reflect.get(target, key, receiver);
            return async (n: number) => {
              const gate = await target.getGate(n);
              return gate.state === "pending" ? { ...gate, notice: "the gate has not started: Actions may be disabled" } : gate;
            };
          },
        }),
      }),
    });
    roots.push(h.root);
    const record = await runExperiment(new Experiment(h.deps), h.runDir, "exp-001", () => h.store.load("exp-001"));
    expect(record.verdict).toBe("KEPT"); // the verdict is the same as without the notice
    const events = readFileSync(join(h.runDir.root, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { step: string; result: string; link?: string });
    const warnings = events.filter((e) => e.step === "gate-warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.result).toContain("Actions may be disabled");
    expect(warnings[0]!.link).toMatch(/pull/);
  });
  it("logs nothing when the gate gives no notice", async () => {
    const h = await createHarness();
    roots.push(h.root);
    await runExperiment(new Experiment(h.deps), h.runDir, "exp-001", () => h.store.load("exp-001"));
    expect(readFileSync(join(h.runDir.root, "log.jsonl"), "utf8")).not.toContain("gate-warning");
  });
});
