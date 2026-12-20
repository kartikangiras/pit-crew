import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitCheckout } from "../src/git.ts";
import { realDeps, runOnce } from "../src/main.ts";
import { Mechanic } from "../src/mechanic.ts";
import { RunDir } from "../src/store.ts";
import { RealTirion } from "../src/tirion-launcher.ts";

const KEY = "sk-ant-SECRETKEY-0123456789";
const start = process.cwd();
const roots: string[] = [];
afterEach(() => {
  process.chdir(start);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A temporary project folder with the fork at `.work/fork`, and a stand-in `tirion` that behaves like the real one about
 * paths: it resolves --result-file against its own working directory (the checkout) and writes it there only if the folder
 * exists. MODE=quiet makes it exit 0 without a result file, saying something on stderr.
 */
function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pitcrew-relative-")));
  roots.push(root);
  const fork = join(root, ".work", "fork");
  mkdirSync(fork, { recursive: true });
  execFileSync("git", ["init", "-q", fork], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  const bin = join(root, "tirion");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const file = path.resolve(args[args.indexOf("--result-file") + 1]); // from this process's own directory
if (process.env.MODE === "quiet") { process.stderr.write("could not sign in with " + process.env.ANTHROPIC_API_KEY + "\\n"); process.exit(0); }
if (fs.existsSync(path.dirname(file))) fs.writeFileSync(file, JSON.stringify({ exit_code: 0, outcome: { status: "completed" }, tools: { denials: 0 }, usage: { turn: { estimated_usd_micros: 5 } } }));
`,
  );
  chmodSync(bin, 0o755);
  return { root, fork, bin };
}

const env = (bin: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  GITHUB_TOKEN: "ghp_x",
  OMEGA_MODEL: "anthropic:claude-sonnet-5-5",
  ANTHROPIC_API_KEY: KEY,
  TIRION_BIN: bin,
  PATH: process.env.PATH,
  ...extra,
});

describe("a relative runs folder and a relative checkout", () => {
  it("still give the Mechanic its result: Tirion runs in the checkout, so it must get an absolute path", async () => {
    const { root, bin } = project();
    process.chdir(root); // the crew runs from the project folder
    const ctx = { runDir: new RunDir("runs/2026-12-20"), runsRoot: "runs" }; // relative, as main used to build them
    const deps = await realDeps({ env: env(bin), forkDir: ".work/fork", apiBase: "http://127.0.0.1:9" })(ctx);
    expect(isAbsolute(deps.checkout.dir())).toBe(true);
    const outcome = await deps.mechanic.run({ sessionId: "exp-20261220-000100-change", prompt: "x", cwd: deps.checkout.dir() });
    expect(outcome, outcome.problem ?? "").toMatchObject({ ok: true, costMicros: 5 });
    expect(existsSync(join(root, "runs", "2026-12-20", "tirion", "exp-20261220-000100-change.result.json"))).toBe(true);
    expect(existsSync(join(root, ".work", "fork", "runs"))).toBe(false); // nothing was written into the checkout
  });
  it("is what the stand-in does when it is given a relative path: the file is not found (the bug)", async () => {
    const { root, fork, bin } = project();
    process.chdir(root);
    const mechanic = new Mechanic(
      {
        // A launcher without the fix: it hands the relative path on as it is.
        launch: async (launch) => {
          const { spawnSync } = await import("node:child_process");
          const run = spawnSync(bin, ["--result-file", launch.resultFile], { cwd: launch.cwd, encoding: "utf8" });
          return { exitCode: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
        },
      },
      { resultsDir: "runs/2026-12-20/tirion" },
    );
    mkdirSync("runs/2026-12-20/tirion", { recursive: true });
    const outcome = await mechanic.run({ sessionId: "exp-1-change", prompt: "x", cwd: fork });
    expect(outcome.ok).toBe(false);
    expect(outcome.problem).toContain("does not say completed");
  });
  it("makes the runs folder absolute once, in runOnce", async () => {
    const { root } = project();
    process.chdir(root);
    let seen = "";
    await runOnce({
      runsRoot: "runs",
      now: () => new Date(2026, 11, 20, 1, 2, 3),
      io: { out: () => {} },
      build: async (context) => {
        seen = context.runDir.root;
        throw new Error("stop here");
      },
    }).catch(() => undefined);
    expect(seen).toBe(join(root, "runs", "2026-12-20"));
  });
  it("makes the checkout absolute for git and for Tirion's working directory", () => {
    const { root } = project();
    process.chdir(root);
    expect(new GitCheckout(".work/fork").dir()).toBe(join(root, ".work", "fork"));
  });
});

describe("RealTirion", () => {
  it("turns a relative result file and checkout into absolute ones, and writes where the Mechanic looks", async () => {
    const { root, bin } = project();
    process.chdir(root);
    mkdirSync("results", { recursive: true });
    const out = await new RealTirion({ bin, env: process.env }).launch({ sessionId: "s", prompt: "x", cwd: ".work/fork", resultFile: "results/s.result.json" });
    expect(out.exitCode).toBe(0);
    expect(existsSync(join(root, "results", "s.result.json"))).toBe(true);
  });
  it("does not start Tirion when the checkout does not exist, and says so", async () => {
    const { root, bin } = project();
    const out = await new RealTirion({ bin, env: process.env }).launch({ sessionId: "s", prompt: "x", cwd: join(root, "missing"), resultFile: join(root, "r.json") });
    expect(out).toEqual({ exitCode: 1, stdout: "", stderr: `the checkout ${join(root, "missing")} does not exist` });
    const file = new RealTirion({ bin, env: process.env }).launch({ sessionId: "s", prompt: "x", cwd: bin, resultFile: join(root, "r.json") });
    expect((await file).stderr).toContain("does not exist"); // a file is not a checkout
  });
  it("blanks secrets out of what Tirion said, from its environment and from the settings", async () => {
    const { root, fork, bin } = project();
    const out = await new RealTirion({ bin, env: { ...process.env, MODE: "quiet", ANTHROPIC_API_KEY: KEY }, secrets: ["other-secret"] }).launch({ sessionId: "s", prompt: "x", cwd: fork, resultFile: join(root, "r.json") });
    expect(out.stderr).toBe("could not sign in with [redacted]\n");
    const more = await new RealTirion({ bin, env: { ...process.env, MODE: "quiet", ANTHROPIC_API_KEY: "other-secret" }, secrets: ["other-secret"] }).launch({ sessionId: "s", prompt: "x", cwd: fork, resultFile: join(root, "r.json") });
    expect(more.stderr).toBe("could not sign in with [redacted]\n");
  });
});

describe("the Mechanic after an exit 0 without a usable result", () => {
  it("says where it looked and what Tirion's stderr ended with, without a secret", async () => {
    const { root, fork, bin } = project();
    const tirion = new RealTirion({ bin, env: { ...process.env, MODE: "quiet", ANTHROPIC_API_KEY: KEY } });
    const mechanic = new Mechanic(tirion, { resultsDir: join(root, "results") });
    const outcome = await mechanic.run({ sessionId: "exp-9-change", prompt: "x", cwd: fork });
    expect(outcome.ok).toBe(false);
    expect(outcome.problem).toBe(`Tirion exited 0 but its result file ${join(root, "results", "exp-9-change.result.json")} does not say completed; stderr ended: could not sign in with [redacted]`);
    expect(outcome.problem).not.toContain(KEY);
  });
  it("keeps the message short when Tirion said nothing", async () => {
    const { root, fork, bin } = project();
    const mechanic = new Mechanic(new RealTirion({ bin, env: process.env }), { resultsDir: join(root, "no-such-folder") });
    const outcome = await mechanic.run({ sessionId: "exp-8-change", prompt: "x", cwd: fork });
    expect(outcome.problem).toBe(`Tirion exited 0 but its result file ${join(root, "no-such-folder", "exp-8-change.result.json")} does not say completed`);
  });
});
