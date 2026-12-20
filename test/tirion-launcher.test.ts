import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Mechanic } from "../src/mechanic.ts";
import { RealTirion, TIRION_TIMEOUT_SECONDS, tirionArgs, tirionEnv } from "../src/tirion-launcher.ts";

let root = "";
let cwd = "";
let bin = "";
let report = "";
const roots: string[] = [];

/**
 * A stand-in `tirion`: writes what it was given (arguments, directory, whether it saw a token) to `report`, writes a result
 * file like Tirion 0.5.0 does, then behaves as STAND_IN_MODE says.
 */
const SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
fs.writeFileSync(process.env.STAND_IN_REPORT, JSON.stringify({
  args, pid: process.pid, cwd: process.cwd(), github: process.env.GITHUB_TOKEN ?? null, gh: process.env.GH_TOKEN ?? null, other: process.env.PITCREW_KEEP ?? null,
}));
const mode = process.env.STAND_IN_MODE ?? "done";
function finish(code) {
  fs.mkdirSync(require("node:path").dirname(at("--result-file")), { recursive: true });
  fs.writeFileSync(at("--result-file"), JSON.stringify({
    exit_code: code, outcome: { status: code === 0 ? "completed" : "failed" },
    tools: { calls: 1, successes: 1, errors: 0, denials: 0 }, usage: { turn: { estimated_usd_micros: 42_000 } },
  }));
  process.exit(code);
}
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "killed") process.kill(process.pid, "SIGKILL");
else if (mode === "slow") { process.stdout.write("working\\n"); setTimeout(() => finish(0), 1500); }
else {
  const code = { done: 0, failed: 1, lost: 75, timeout: 143, busy: 1 }[mode];
  if (mode === "busy") process.stderr.write("session x runs in another Tirion process\\n");
  else if (mode === "failed") { process.stderr.write("something went wrong\\n"); process.stdout.write("partial output\\n"); }
  finish(code);
}
`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pitcrew-tirion-"));
  roots.push(root);
  cwd = join(root, "checkout");
  mkdirSync(cwd);
  bin = join(root, "tirion");
  report = join(root, "report.json");
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
});
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const env = (mode: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...process.env, STAND_IN_MODE: mode, STAND_IN_REPORT: report, ...extra });
const launch = (extra: Partial<{ prompt: string; sessionId: string; resultFile: string }> = {}) => ({
  sessionId: "exp-20261219-231501-change",
  prompt: "Split the oracle job into two parts; keep \"quotes\" and $HOME and a newline\nintact.",
  cwd,
  resultFile: join(root, "results", "exp-20261219-231501-change.result.json"),
  ...extra,
});
const seen = () => JSON.parse(readFileSync(report, "utf8")) as { pid: number; args: string[]; cwd: string; github: string | null; gh: string | null; other: string | null };

describe("the arguments Tirion gets", () => {
  it("are fixed, in order, with the prompt as one argument and no shell", () => {
    expect(tirionArgs(launch())).toEqual([
      "--prompt",
      launch().prompt,
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--timeout",
      "1800",
      "--format",
      "result-json",
      "--result-file",
      launch().resultFile,
      "--session-id",
      "exp-20261219-231501-change",
      "--resume-existing",
    ]);
    expect(TIRION_TIMEOUT_SECONDS).toBe(1800);
    expect(tirionArgs(launch(), 60)[7]).toBe("60");
  });
  it("come without the GitHub token in the environment", () => {
    const clean = tirionEnv({ GITHUB_TOKEN: "t", GH_TOKEN: "u", ANTHROPIC_API_KEY: "k", PATH: "/bin" });
    expect(clean).toEqual({ ANTHROPIC_API_KEY: "k", PATH: "/bin" });
  });
});

describe("RealTirion against a stand-in tirion", () => {
  it("runs it in the checkout with the fixed arguments and without GITHUB_TOKEN", async () => {
    const tirion = new RealTirion({ bin, env: env("done", { GITHUB_TOKEN: "ghp_SECRET", GH_TOKEN: "ghp_OTHER", PITCREW_KEEP: "yes" }) });
    expect(await tirion.launch(launch())).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    const got = seen();
    expect(got.args).toEqual(tirionArgs(launch()));
    expect(got.args[1]).toBe(launch().prompt); // quotes, $HOME and the newline arrive as they are
    expect(realpathSync(got.cwd)).toBe(realpathSync(cwd)); // macOS tmpdir is a symlink
    expect(got.github).toBeNull();
    expect(got.gh).toBeNull();
    expect(got.other).toBe("yes");
  });
  it("uses TIRION_BIN from the environment when no program is given", async () => {
    const tirion = new RealTirion({ env: env("done", { TIRION_BIN: bin }) });
    expect((await tirion.launch(launch())).exitCode).toBe(0);
    expect(seen().args).toContain("--resume-existing");
  });
  it("hands on Tirion's exit codes and what it said", async () => {
    for (const [mode, code] of [["done", 0], ["failed", 1], ["lost", 75], ["timeout", 143]] as const) {
      expect((await new RealTirion({ bin, env: env(mode) }).launch(launch())).exitCode, mode).toBe(code);
    }
    const failed = await new RealTirion({ bin, env: env("failed") }).launch(launch());
    expect(failed).toEqual({ exitCode: 1, stdout: "partial output\n", stderr: "something went wrong\n" });
    const busy = await new RealTirion({ bin, env: env("busy") }).launch(launch());
    expect(busy.stderr).toContain("runs in another Tirion process");
  });
  it("reports 143 for a process that was killed by a signal", async () => {
    expect((await new RealTirion({ bin, env: env("killed") }).launch(launch())).exitCode).toBe(143);
  });
  it("stops a process that hangs past Tirion's own timeout plus the grace, and says 143", async () => {
    const tirion = new RealTirion({ bin, env: env("hang"), timeoutSeconds: 1, graceMs: 100 });
    const started = Date.now();
    expect((await tirion.launch(launch())).exitCode).toBe(143);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1090);
    expect(seen().args[7]).toBe("1");
  });
  it("does not stop a session sooner than Tirion's timeout: 30 minutes plus 2 by default", async () => {
    const tirion = new RealTirion({ bin, env: env("done") });
    expect((await tirion.launch(launch())).exitCode).toBe(0);
    expect(seen().args[7]).toBe("1800");
  });
  it("keeps only the end of a very long output", async () => {
    const noisy = join(root, "noisy");
    writeFileSync(noisy, `#!/usr/bin/env node\nprocess.stdout.write("x".repeat(200000) + "END");\nprocess.stderr.write("y".repeat(200000) + "FIN");\n`);
    chmodSync(noisy, 0o755);
    const out = await new RealTirion({ bin: noisy, env: process.env }).launch(launch());
    expect(out.stdout.length).toBe(64 * 1024);
    expect(out.stdout.endsWith("END")).toBe(true);
    expect(out.stderr.endsWith("FIN")).toBe(true);
  });
  it("says so when the program cannot be started", async () => {
    const out = await new RealTirion({ bin: join(root, "missing"), env: process.env }).launch(launch());
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toMatch(/could not start .*missing: .*ENOENT/);
  });
});

describe("RealTirion survives our own kill -9", () => {
  const SRC = join(process.cwd(), "src", "tirion-launcher.ts");
  const waitFor = async (what: () => boolean, ms = 8000): Promise<boolean> => {
    for (const start = Date.now(); Date.now() - start < ms; ) {
      if (what()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return what();
  };

  it("starts Tirion in its own process group, with output in files next to the result file; a killed crew does not stop it", async () => {
    const crew = join(root, "crew.ts");
    writeFileSync(crew, `import { RealTirion } from ${JSON.stringify(SRC)};\nawait new RealTirion({ bin: process.env.BIN, env: process.env }).launch(JSON.parse(process.env.LAUNCH));\n`);
    const resultFile = join(root, "results", "survivor.result.json");
    mkdirSync(join(root, "results")); // the Mechanic's folder exists before Tirion starts
    const child = spawn(process.execPath, [crew], { env: { ...env("slow"), BIN: bin, LAUNCH: JSON.stringify(launch({ sessionId: "survivor", resultFile })) }, stdio: "ignore" });
    expect(await waitFor(() => existsSync(report) && readdirSync(join(root, "results")).some((f) => f.endsWith(".stdout")))).toBe(true);
    const tirionPid = seen().pid;
    expect(tirionPid).not.toBe(child.pid);
    // Its own process group: it is the leader, and we are not in it.
    const groupOf = (pid: number) => Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)]).toString().trim());
    expect(groupOf(tirionPid)).toBe(tirionPid);
    expect(groupOf(child.pid!)).not.toBe(tirionPid);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    // Tirion carries on, and writes its result file after the crew is dead.
    expect(existsSync(resultFile)).toBe(false);
    expect(await waitFor(() => existsSync(resultFile))).toBe(true);
    expect(JSON.parse(readFileSync(resultFile, "utf8"))).toMatchObject({ exit_code: 0, outcome: { status: "completed" } });
    const files = readdirSync(join(root, "results"));
    const stdout = files.find((f) => f.endsWith(".stdout"))!;
    expect(stdout.startsWith("survivor.result.json.")).toBe(true);
    expect(readFileSync(join(root, "results", stdout), "utf8")).toBe("working\n"); // what it said went to a file, not to a pipe that broke
    // The restarted Mechanic reads the finished result; it does not launch Tirion again.
    let launches = 0;
    const mechanic = new Mechanic({ launch: async () => (launches++, { exitCode: 1, stdout: "", stderr: "" }) }, { resultsDir: join(root, "results"), sleep: async () => {} });
    expect(await mechanic.run({ sessionId: "survivor", prompt: "x", cwd })).toMatchObject({ ok: true, costMicros: 42_000 });
    expect(launches).toBe(0);
  });

  it("removes its output files when the launch ends here, and keeps what it said apart for each launch", async () => {
    mkdirSync(join(root, "results"));
    const tirion = new RealTirion({ bin, env: env("failed") });
    await tirion.launch(launch());
    await tirion.launch(launch());
    expect(readdirSync(join(root, "results"))).toEqual(["exp-20261219-231501-change.result.json"]); // the result file only
  });
});

describe("the Mechanic with the real launcher", () => {
  it("finishes a session: the result file says completed, and the cost is read from it", async () => {
    const mechanic = new Mechanic(new RealTirion({ bin, env: env("done") }), { resultsDir: join(root, "results"), pollMs: 1, sleep: async () => {} });
    const outcome = await mechanic.run({ sessionId: "exp-1-change", prompt: "do it", cwd });
    expect(outcome).toMatchObject({ ok: true, problem: null, costMicros: 42_000 });
    expect(seen().args).toContain(join(root, "results", "exp-1-change.result.json"));
  });
  it("tries again after 75 (connection lost) and reports a timeout as one", async () => {
    let calls = 0;
    const flaky = {
      launch: async (l: Parameters<RealTirion["launch"]>[0]) => {
        calls++;
        return new RealTirion({ bin, env: env(calls === 1 ? "lost" : "done") }).launch(l);
      },
    };
    const mechanic = new Mechanic(flaky, { resultsDir: join(root, "results"), pollMs: 1, sleep: async () => {} });
    expect((await mechanic.run({ sessionId: "exp-2-change", prompt: "x", cwd })).ok).toBe(true);
    expect(calls).toBe(2);
    const timedOut = new Mechanic(new RealTirion({ bin, env: env("timeout") }), { resultsDir: join(root, "results"), sleep: async () => {} });
    expect((await timedOut.run({ sessionId: "exp-3-change", prompt: "x", cwd })).problem).toBe("Tirion ran out of time");
  });
});
