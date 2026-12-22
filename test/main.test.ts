import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { anthropicStream } from "./anthropic-stub.ts";
import { loadRealData } from "../src/config.ts";
import { GitHubRest } from "../src/github/rest.ts";
import { createHarness, nightBuild } from "../src/fakes/harness.ts";
import { GitCheckout } from "../src/git.ts";
import { modelKeyNames } from "../src/check.ts";
import { USAGE, UsageError, dateOf, findUnfinished, main, newId, parseArgs, realDeps, withEnvFile, type DepsFactory } from "../src/main.ts";
import { RealTirion } from "../src/tirion-launcher.ts";
import { assertSessionId } from "../src/util.ts";
import { RunDir } from "../src/store.ts";

const TOKEN = "ghp_SECRETtoken0123456789abcdef";
const KEY = "sk-ant-SECRETKEY-0123456789";
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pitcrew-main-"));
  roots.push(dir);
  return dir;
};
const collect = () => {
  const lines: string[] = [];
  return { lines, io: { out: (line: string) => void lines.push(line) }, text: () => lines.join("\n") };
};
const gitHome = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
function fork(origin = "https://github.com/kartikangiras/typeorm.git"): string {
  const dir = join(tmp(), "fork");
  execFileSync("git", ["init", "-q", dir], { env: gitHome });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", origin], { env: gitHome });
  return dir;
}

describe("arguments", () => {
  it("takes --check, and --once with or without an idea", () => {
    expect(parseArgs(["--check"])).toEqual({ mode: "check" });
    expect(parseArgs(["--once"])).toEqual({ mode: "once" });
    expect(parseArgs(["--once", "--idea", "Split  sap\n in two"])).toEqual({ mode: "once", idea: "Split sap in two" });
    expect(parseArgs(["--idea=Start Oracle first", "--once"])).toEqual({ mode: "once", idea: "Start Oracle first" });
  });
  it("takes --hours or --until for the overnight loop", () => {
    expect(parseArgs(["--hours", "8"])).toEqual({ mode: "night", hours: 8 });
    expect(parseArgs(["--hours=1.5"])).toEqual({ mode: "night", hours: 1.5 });
    expect(parseArgs(["--", "--until", "06:30"])).toEqual({ mode: "night", until: "06:30" });
    expect(parseArgs(["--until= 7:05 "])).toEqual({ mode: "night", until: "7:05" });
  });
  it("ignores the lone -- that pnpm run passes on", () => {
    expect(parseArgs(["--", "--check"])).toEqual({ mode: "check" });
    expect(parseArgs(["--once", "--", "--idea", "x"])).toEqual({ mode: "once", idea: "x" });
  });
  it("refuses what it does not understand, with a message", () => {
    const bad = (argv: string[]) => {
      try {
        parseArgs(argv);
      } catch (error) {
        expect(error).toBeInstanceOf(UsageError);
        return (error as Error).message;
      }
      return "accepted";
    };
    expect(bad([])).toBe("choose --check, --once, --hours or --until");
    expect(bad(["--check", "--once"])).toBe("choose one of --check, --once, --hours or --until, not several");
    expect(bad(["--once", "--hours", "2"])).toBe("choose one of --check, --once, --hours or --until, not several");
    expect(bad(["--hours", "2", "--until", "06:00"])).toBe("choose --hours or --until, once");
    expect(bad(["--until", "06:00", "--hours", "2"])).toBe("choose --hours or --until, once");
    expect(bad(["--hours", "2", "--hours", "3"])).toBe("choose --hours or --until, once");
    for (const hours of [["--hours"], ["--hours", "0"], ["--hours", "-1"], ["--hours", "abc"], ["--hours", " "], ["--hours", "49"], ["--hours="]]) expect(bad(hours), hours.join(" ")).toBe("--hours needs a number above 0 and at most 48");
    for (const until of [["--until"], ["--until", "6"], ["--until", "25:00"], ["--until=noon"]]) expect(bad(until), until.join(" ")).toBe("--until needs a time of day such as 06:30");
    expect(bad(["--hours", "2", "--idea", "x"])).toBe("--idea goes with --once");
    expect(bad(["--hours", "48"])).toBe("accepted");
    expect(bad(["--once", "--forever"])).toBe("unknown argument --forever");
    expect(bad(["--once", "--idea"])).toBe("--idea needs some text");
    expect(bad(["--once", "--idea", "  "])).toBe("--idea needs some text");
    expect(bad(["--once", "--idea="])).toBe("--idea needs some text");
    expect(bad(["--check", "--idea", "x"])).toBe("--idea goes with --once");
    expect(bad(["--once", "--idea", "x".repeat(501)])).toBe("--idea is longer than 500 characters");
    expect(bad(["--once", "--idea", "x".repeat(500)])).toBe("accepted");
  });
  it("prints the usage and exits 2 for a bad command line", async () => {
    const out = collect();
    expect(await main(["--nope"], { io: out.io, envFile: null })).toBe(2);
    expect(out.text()).toContain("unknown argument --nope");
    expect(out.text()).toContain(USAGE);
  });
});

describe("ids and folders", () => {
  it("make an id with the date and time, unique across nights, and fit for Tirion's session ids", () => {
    const night = new Date(2026, 11, 19, 23, 15, 1);
    const morning = new Date(2026, 11, 20, 0, 5, 9);
    expect(dateOf(night)).toBe("2026-12-19");
    expect(newId(night)).toBe("exp-20261219-231501");
    expect(newId(morning)).toBe("exp-20261220-000509");
    expect(newId(new Date(2026, 0, 2, 3, 4, 5))).toBe("exp-20260102-030405");
    // The same time of day on another night is another id.
    expect(newId(new Date(2027, 11, 19, 23, 15, 1))).not.toBe(newId(night));
    for (const suffix of ["-change", "-fix-2", "-plant-2"]) expect(assertSessionId(`${newId(night)}${suffix}`)).toBeTruthy();
  });
  it("find the newest unfinished experiment in any night's folder", () => {
    const root = tmp();
    expect(findUnfinished(join(root, "none"))).toBeNull();
    const put = (date: string, id: string, phase?: string) => {
      const dir = join(root, date, "experiments");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${id}.json`), "{}");
      if (phase) writeFileSync(join(dir, `${id}.checkpoint.json`), JSON.stringify({ workflowRunId: "r", checkpoint: { phase } }));
    };
    mkdirSync(join(root, "2026-12-18")); // a night without experiments
    expect(findUnfinished(root)).toBeNull();
    put("2026-12-19", "exp-20261219-231501", "finished");
    expect(findUnfinished(root)).toBeNull();
    put("2026-12-19", "exp-20261219-233000", "running");
    put("2026-12-19", "exp-20261219-225000"); // no checkpoint yet: killed in the first step
    expect(findUnfinished(root)).toEqual({ date: "2026-12-19", id: "exp-20261219-233000" });
    put("2026-12-20", "exp-20261220-000100", "finished");
    expect(findUnfinished(root)).toEqual({ date: "2026-12-19", id: "exp-20261219-233000" });
    put("2026-12-20", "exp-20261220-010000");
    expect(findUnfinished(root)).toEqual({ date: "2026-12-20", id: "exp-20261220-010000" });
  });
});

describe("the settings file", () => {
  it("is read when there is one, and the real environment wins over it", () => {
    const file = join(tmp(), "settings");
    writeFileSync(file, "ONLY_IN_FILE=one\n# a comment\nIN_BOTH=from-file\nQUOTED=\"7\"\n");
    expect(withEnvFile({ IN_BOTH: "from-environment" }, file)).toEqual({ ONLY_IN_FILE: "one", IN_BOTH: "from-environment", QUOTED: "7" });
    expect(withEnvFile({ A: "1" }, null)).toEqual({ A: "1" });
    expect(withEnvFile({ A: "1" }, join(tmp(), "missing"))).toEqual({ A: "1" });
  });
});

describe("--once with fakes", () => {
  const night = new Date(2026, 11, 19, 23, 15, 1);
  const after = new Date(2026, 11, 20, 0, 30, 0);
  /** The harness's fake GitHub, Tirion and agents, in the folder of the night the experiment belongs to. */
  const fakes =
    (root: string, instrument?: Parameters<typeof createHarness>[0] extends infer O ? (O extends { instrument?: infer I } ? I : never) : never): DepsFactory =>
    async ({ runDir }) =>
      (await createHarness({ root, runDate: basename(runDir.root), ...(instrument ? { instrument } : {}) })).deps;

  it("runs one experiment from pick to record, with the log in runs/<date>/", async () => {
    const root = tmp();
    const out = collect();
    const code = await main(["--once"], { envFile: null, env: {}, io: out.io, runsRoot: join(root, "runs"), now: () => night, build: fakes(root) });
    expect(code, out.text()).toBe(0);
    expect(out.lines[0]).toBe("starting experiment exp-20261219-231501 (runs/2026-12-19)");
    expect(out.text()).toMatch(/exp-20261219-231501: KEPT/);
    expect(out.text()).toMatch(/pull request: /);
    expect(out.text()).toMatch(/log: runs\/2026-12-19\/log\.md/);
    const day = join(root, "runs", "2026-12-19");
    const events = readFileSync(join(day, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { experiment: string; step: string });
    expect(events.map((e) => e.step)).toEqual(expect.arrayContaining(["pick", "change", "gate", "time", "inspect", "confirm", "merge", "record"]));
    expect(new Set(events.map((e) => e.experiment))).toEqual(new Set(["exp-20261219-231501"]));
    expect(readFileSync(join(day, "log.md"), "utf8")).toContain("**exp-20261219-231501** pick:");
    expect(findUnfinished(join(root, "runs"))).toBeNull();
  });

  it("finishes the unfinished experiment after midnight, in the night's own folder, and starts a new one only after that", async () => {
    const root = tmp();
    const runsRoot = join(root, "runs");
    // The first start dies in the change step.
    const dies = fakes(root, (ports) => ({
      checkout: {
        dir: () => ports.checkout.dir(),
        prepareBranch: (branch: string, base: string) => ports.checkout.prepareBranch(branch, base),
        diff: (branch: string, base: string) => ports.checkout.diff(branch, base),
        commitAndPush: async () => {
          throw new Error("killed in the change step");
        },
      },
    }));
    const first = collect();
    expect(await main(["--once"], { envFile: null, env: {}, io: first.io, runsRoot, now: () => night, build: dies })).toBe(1);
    expect(first.text()).toContain("FAIL  killed in the change step");
    expect(findUnfinished(runsRoot)).toEqual({ date: "2026-12-19", id: "exp-20261219-231501" });

    // The same command after midnight finishes it, in the folder it began in.
    const second = collect();
    expect(await main(["--once"], { envFile: null, env: {}, io: second.io, runsRoot, now: () => after, build: fakes(root) })).toBe(0);
    expect(second.lines[0]).toBe("finishing the unfinished experiment exp-20261219-231501 (begun on 2026-12-19)");
    expect(second.text()).toMatch(/exp-20261219-231501: /);
    expect(existsSync(join(runsRoot, "2026-12-20"))).toBe(false);
    expect(findUnfinished(runsRoot)).toBeNull();

    // Now nothing is unfinished: the next start is a new experiment, in the new night, under a new id.
    const third = collect();
    expect(await main(["--once"], { envFile: null, env: {}, io: third.io, runsRoot, now: () => after, build: fakes(root) })).toBe(0);
    expect(third.lines[0]).toBe("starting experiment exp-20261220-003000 (runs/2026-12-20)");
    expect(existsSync(join(runsRoot, "2026-12-20", "experiments", "exp-20261220-003000.json"))).toBe(true);
  });

  it("gives the Tirion sessions of the two nights different ids", async () => {
    const root = tmp();
    const runsRoot = join(root, "runs");
    await main(["--once"], { envFile: null, env: {}, io: collect().io, runsRoot, now: () => night, build: fakes(root) });
    await main(["--once"], { envFile: null, env: {}, io: collect().io, runsRoot, now: () => after, build: fakes(root) });
    const h = await createHarness({ root, runDate: "2026-12-20" });
    const ids = [...new Set(h.tirion.sessionLog().map((e) => e.sessionId))];
    expect(ids.some((id) => id.startsWith("exp-20261219-231501-"))).toBe(true);
    expect(ids.some((id) => id.startsWith("exp-20261220-003000-"))).toBe(true);
    for (const id of ids) expect(assertSessionId(id)).toBe(id);
  });

  it("passes the idea to the factory", async () => {
    const root = tmp();
    let seen: string | undefined;
    const build: DepsFactory = async (context) => {
      seen = context.idea;
      return (await createHarness({ root, runDate: basename(context.runDir.root) })).deps;
    };
    await main(["--once", "--idea", "Start Oracle first"], { envFile: null, env: {}, io: collect().io, runsRoot: join(root, "runs"), now: () => night, build });
    expect(seen).toBe("Start Oracle first");
  });

  it("never prints a secret, even from an error", async () => {
    const out = collect();
    const build: DepsFactory = async () => {
      throw new Error(`could not start with ${TOKEN} and ${KEY}`);
    };
    const code = await main(["--once"], { envFile: null, env: { GITHUB_TOKEN: TOKEN, ANTHROPIC_API_KEY: KEY }, io: out.io, runsRoot: join(tmp(), "runs"), now: () => night, build });
    expect(code).toBe(1);
    expect(out.text()).toBe("FAIL  could not start with [redacted] and [redacted]");
  });

  it("uses the settings file for the real clients: without a token it stops and says what is missing", async () => {
    const out = collect();
    const envFile = join(tmp(), "settings");
    writeFileSync(envFile, "OMEGA_MODEL=anthropic:claude-sonnet-5-5\n");
    expect(await main(["--once"], { envFile, env: {}, io: out.io, runsRoot: join(tmp(), "runs"), now: () => night })).toBe(1);
    expect(out.text()).toBe("FAIL  GITHUB_TOKEN is not set");
  });
});

describe("--hours and --until with fakes", () => {
  // A night runs until its end time, so the clock must move: every reading is 10 minutes on, and a wait moves it by its length.
  const movingClock = (start: Date) => {
    let t = start.getTime();
    return {
      now: () => new Date((t += 10 * 60_000)),
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };
  const eveningOf19 = () => new Date(2026, 11, 19, 22, 50, 0);
  it("runs the night, prints the morning report's place, and exits 0; the same command again after it is done is a new night", async () => {
    const root = tmp();
    const out = collect();
    const options = () => ({ envFile: null, env: {}, io: out.io, runsRoot: join(root, "runs"), build: nightBuild(root), ...movingClock(eveningOf19()) });
    expect(await main(["--hours", "8"], options()), out.text()).toBe(0);
    expect(out.text()).toContain("stop: no new experiment: the Analyst has no more ideas");
    expect(out.text()).toContain(`morning report: ${join(root, "runs", "2026-12-19", "morning.md")}`);
    expect(readFileSync(join(root, "runs", "2026-12-19", "morning.md"), "utf8")).toContain("Stage time: 12m27s before");
    expect(await main(["--until", "07:00"], options())).toBe(0);
    expect(existsSync(join(root, "runs", "2026-12-19-2", "night.json"))).toBe(true);
  });
  it("says what stopped it, redacted, and exits 1", async () => {
    const out = collect();
    const build: DepsFactory = async () => {
      throw new Error(`token ${TOKEN} refused`);
    };
    const code = await main(["--hours", "1"], { envFile: null, env: { GITHUB_TOKEN: TOKEN }, io: out.io, runsRoot: join(tmp(), "runs"), now: () => new Date(2026, 11, 19, 23, 0, 0), build });
    expect(code).toBe(1);
    expect(out.text()).toBe("FAIL  token [redacted] refused");
  });
  it("logs a permanent error redacted and waits it out until the time kept for the comparison; the night still ends with exit 0", async () => {
    const root = tmp();
    const out = collect();
    const build = nightBuild(root, { instrument: (ports) => ({ gh: Object.assign(Object.create(ports.gh) as typeof ports.gh, { createPullRequest: async () => Promise.reject(new Error(`answered 403: ${TOKEN}`)) }) }) });
    const code = await main(["--hours", "8"], { envFile: null, env: { GITHUB_TOKEN: TOKEN }, io: out.io, runsRoot: join(root, "runs"), build, ...movingClock(eveningOf19()) });
    expect(code).toBe(0);
    expect(out.text()).toContain("waiting 15 minutes");
    expect(out.text()).toContain("answered 403: [redacted]");
    expect(out.text()).not.toContain(TOKEN);
    expect(readFileSync(join(root, "runs", "2026-12-19", "log.md"), "utf8")).not.toContain(TOKEN);
  });
});

describe("the real clients", () => {
  const env = { GITHUB_TOKEN: TOKEN, OMEGA_MODEL: "anthropic:claude-sonnet-5-5", ANTHROPIC_API_KEY: KEY, MAX_JOBS: "30", BUDGET_USD: "6" };
  const context = () => {
    const runsRoot = join(tmp(), "runs");
    return { runDir: new RunDir(join(runsRoot, "2026-12-19")), runsRoot };
  };

  it("are built from the environment: the fork's checkout, GitHub, Tirion's result folder and the real config", async () => {
    const forkDir = fork();
    const ctx = context();
    const deps = await realDeps({ env, forkDir, apiBase: "http://127.0.0.1:9" })({ ...ctx, idea: "Split sap" });
    expect(deps.gh).toBeInstanceOf(GitHubRest);
    expect(deps.checkout).toBeInstanceOf(GitCheckout);
    expect(deps.checkout.dir()).toBe(forkDir);
    expect(deps.config).toMatchObject({ baseRef: "master", baselineRef: "pit-crew-baseline", maxJobs: 30 });
    expect(deps.config.baselineMedianMs()).toBe(701_000);
    expect(deps.config.analystContext().backlog[0]).toContain("Split sap");
    expect(deps.mechanic.resultFile("exp-1-change")).toBe(join(ctx.runDir.tirionDir(), "exp-1-change.result.json"));
    expect(deps.ledger.overBudget()).toBe(false);
    deps.ledger.record("x", 6, "omega");
    expect(deps.ledger.overBudget()).toBe(true); // BUDGET_USD=6
    expect(deps.runDir).toBe(ctx.runDir);
    expect(RealTirion.name).toBe("RealTirion");
  });
  it("give Omega's agents the key from the settings object, which is not in process.env", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined as unknown as string);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined as unknown as string);
    vi.stubEnv("ANTHROPIC_BASE_URL", undefined as unknown as string);
    const seenKeys: (string | string[] | undefined)[] = [];
    const bodies: string[] = [];
    const pick = { idea: "Split oracle into two parts", kind: "job", db: "oracle", modification: { match: "oracle", split: 2 }, expectation: "faster", prompt: "Split the oracle job" };
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seenKeys.push(req.headers["x-api-key"]);
        bodies.push(`${req.method} ${req.url}`);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(anthropicStream(JSON.stringify(pick), { input: 100, output: 50 }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const settings = { ...env, ANTHROPIC_BASE_URL: url } as NodeJS.ProcessEnv;
      const deps = await realDeps({ env: settings, forkDir: fork(), apiBase: "http://127.0.0.1:9" })(context());
      const pitch = await deps.analyst.pick({ jobs: loadRealData().jobTable, backlog: [], history: [] });
      expect(pitch?.pick.idea).toBe("Split oracle into two parts");
      expect(pitch!.estimateMs).toBeLessThan(pitch!.baselineMs);
      expect(seenKeys).toEqual([KEY]); // the Analyst's call reached the server with the key from the object
      expect(bodies[0]).toBe("POST /v1/messages");
      expect(deps.analyst.costUsd).toBeGreaterThan(0);
      expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("give tirion this process's own environment, never the GitHub token or anything from the settings file", async () => {
    const dir = tmp();
    const report = join(dir, "report.json");
    const bin = join(dir, "tirion");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const e = process.env;
fs.writeFileSync(process.env.STAND_IN_REPORT, JSON.stringify({ own: e.OWN ?? null, fromFile: e.ONLY_IN_FILE ?? null, key: e.ANTHROPIC_API_KEY ?? null, token: e.GITHUB_TOKEN ?? null, gh: e.GH_TOKEN ?? null }));
fs.mkdirSync(require("node:path").dirname(at("--result-file")), { recursive: true });
fs.writeFileSync(at("--result-file"), JSON.stringify({ exit_code: 0, outcome: { status: "completed" }, tools: { denials: 0 }, usage: { turn: { estimated_usd_micros: 1 } } }));
`,
    );
    chmodSync(bin, 0o755);
    const own = { PATH: process.env.PATH, OWN: "yes", STAND_IN_REPORT: report, GITHUB_TOKEN: "ghp_FROM_THE_SHELL" } as NodeJS.ProcessEnv;
    // What main builds: the settings file on top of the process's environment.
    const merged = { ...env, ...own, ONLY_IN_FILE: "file-value", TIRION_BIN: bin, GITHUB_TOKEN: TOKEN } as NodeJS.ProcessEnv;
    const forkDir = fork();
    const deps = await realDeps({ env: merged, processEnv: own, forkDir, apiBase: "http://127.0.0.1:9" })(context());
    const outcome = await deps.mechanic.run({ sessionId: "exp-1-change", prompt: "x", cwd: forkDir });
    expect(outcome.ok).toBe(true); // TIRION_BIN from the settings file found the program
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({ own: "yes", fromFile: null, key: null, token: null, gh: null });
  });
  it("keep Tirion's result files in a folder git ignores", () => {
    const file = join("runs", "2026-12-19", "tirion", "exp-1-change.result.json");
    expect(() => execFileSync("git", ["check-ignore", "-q", file], { cwd: join(import.meta.dirname, ".."), env: gitHome })).not.toThrow();
  });
  it("refuse to start without what they need, naming the setting and never a value", async () => {
    const forkDir = fork();
    const build = (changes: Record<string, string | undefined>, dir = forkDir) => realDeps({ env: { ...env, ...changes } as NodeJS.ProcessEnv, forkDir: dir, apiBase: "http://127.0.0.1:9" })(context());
    await expect(build({ GITHUB_TOKEN: undefined })).rejects.toThrow("GITHUB_TOKEN is not set");
    await expect(build({ OMEGA_MODEL: undefined })).rejects.toThrow("OMEGA_MODEL is not set");
    await expect(build({ ANTHROPIC_API_KEY: undefined })).rejects.toThrow("ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is not set");
    await expect(build({ MAX_JOBS: "none" })).rejects.toThrow("MAX_JOBS must be a whole number");
    await expect(build({}, join(tmp(), "no-fork"))).rejects.toThrow(/is not a git checkout of the fork/);
    const error = await build({ GITHUB_TOKEN: undefined }).catch((e: Error) => e);
    expect((error as Error).message).not.toContain(KEY);
  });
});

describe("--check", () => {
  let server: Server;
  let base = "";
  let routes: Record<string, { status?: number; json?: unknown; stream?: string }> = {};
  let methods: string[] = [];
  let writes: string[] = [];
  let auth: (string | undefined)[] = [];
  let keys: (string | string[] | undefined)[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      methods.push(req.method ?? "");
      if (req.method !== "GET") writes.push(`${req.method} ${path}`);
      if (path === "/v1/messages") keys.push(req.headers["x-api-key"]);
      else auth.push(req.headers.authorization);
      const route = routes[`${req.method} ${path}`] ?? routes[path] ?? { status: 404, json: { message: "Not Found" } }; // a route can be for one method only
      res.writeHead(route.status ?? 200, { "content-type": route.stream === undefined ? "application/json" : "text/event-stream" });
      res.end(route.stream ?? JSON.stringify(route.json ?? {}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  // A `git` that logs every call with its GIT_CONFIG_* header, answers a dry-run push as SHIM_PUSH says (ok, perm: a 403, net:
  // no network), refuses a real push loudly, and runs the real git for everything else.
  let gitLog = "";
  beforeEach(() => {
    const dir = tmp();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    gitLog = join(dir, "git.log");
    const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
echo "$* ::count=\${GIT_CONFIG_COUNT-unset} value=\${GIT_CONFIG_VALUE_0-}" >> "${gitLog}"
case " $* " in
  *" push "*)
    case " $* " in *" --dry-run "*) ;; *) echo "REAL PUSH" >> "${gitLog}"; echo "a real push was attempted" >&2; exit 99 ;; esac
    if [ "$SHIM_PUSH" = perm ]; then echo "remote: Permission to kartikangiras/typeorm.git denied to kartikangiras." >&2; echo "fatal: unable to access 'https://github.com/kartikangiras/typeorm.git/': The requested URL returned error: 403 header \${GIT_CONFIG_VALUE_0}" >&2; exit 128; fi
    if [ "$SHIM_PUSH" = net ]; then echo "fatal: unable to access 'https://github.com/kartikangiras/typeorm.git/': Could not resolve host: github.com" >&2; exit 128; fi
    exit 0 ;;
esac
exec "${real}" "$@"
`,
    );
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("GIT_CONFIG_COUNT", undefined as unknown as string);
  });
  const gitCalls = () => (existsSync(gitLog) ? readFileSync(gitLog, "utf8").trim().split("\n").filter(Boolean) : []);
  const pushes = () => gitCalls().filter((line) => line.startsWith("push"));

  // A stand-in for Anthropic's Messages API: the one short answer the check asks for, streamed as the real one does.
  const R = "/repos/kartikangiras/typeorm";
  const good = () => ({
    [`GET ${R}/pulls`]: { json: [{ number: 7 }] }, // the fork has a pull request to put the comment probe on
    [`${R}/issues/7/comments`]: { status: 422, json: { message: "Validation Failed", errors: [{ resource: "IssueComment", code: "missing_field", field: "body" }] } },
    [`${R}/pulls`]: { status: 422, json: { message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] } },
    [`${R}/actions/workflows/tests.yml/dispatches`]: { status: 422, json: { message: "No ref found for: pit-crew/check-none-1" } },
    "/v1/messages": { stream: anthropicStream("OK") },
    "/repos/kartikangiras/typeorm": { json: { permissions: { pull: true, push: true } } },
    "/repos/typeorm/typeorm": { json: { permissions: { pull: true, push: false, admin: false } } },
    "/api/components/show": { json: { component: { key: "kartikangiras_typeorm" } } },
  });

  // A stand-in `tirion`: prints a version and a status; STAND_IN_FAIL says which command fails.
  function standIn(): string {
    const bin = join(tmp(), "tirion");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
const fail = process.env.STAND_IN_FAIL;
if (process.env.GITHUB_TOKEN || process.env.FROM_ENV_FILE) { console.log("TOKEN LEAKED"); process.exit(9); }
if (args === "--version") { if (fail === "version") { console.error("no such thing"); process.exit(3); } console.log("tirion 0.5.0 (stand-in)"); }
else if (args === "vortex status") { if (fail === "vortex") { console.error("vortex is not running"); process.exit(4); } console.log("vortex: ready\\nmodels: 3"); }
else process.exit(2);
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  const settings = (extra: Record<string, string | undefined> = {}) =>
    ({ OMEGA_MODEL: "anthropic:claude-sonnet-5-5", ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: base, GITHUB_TOKEN: TOKEN, TIRION_BIN: standIn(), PATH: process.env.PATH, ...extra }) as NodeJS.ProcessEnv;
  const check = async (env: NodeJS.ProcessEnv, extra: { routes?: typeof routes; forkDir?: string } = {}) => {
    routes = extra.routes ?? good();
    methods = [];
    writes = [];
    auth = [];
    keys = [];
    const out = collect();
    const code = await main(["--", "--check"], { envFile: null, env, io: out.io, apiBase: base, sonarBase: base, forkDir: extra.forkDir ?? fork() });
    return { code, text: out.text(), lines: out.lines };
  };

  it("passes with everything in place, writes nothing and never prints a secret", async () => {
    const result = await check(settings());
    expect(result.code, result.text).toBe(0);
    expect(result.lines).toEqual([
      "ok    OMEGA_MODEL is set",
      "ok    ANTHROPIC_API_KEY is set",
      expect.stringMatching(/^ok    the model answered through the crew's provider \(cost \$0\.\d{5}\)$/),
      "ok    GITHUB_TOKEN is set",
      "info  MAX_JOBS=20 BUDGET_USD=15",
      "ok    tirion --version: tirion 0.5.0 (stand-in)",
      "info  tirion vortex status (report only): exit 0: vortex: ready | models: 3",
      expect.stringMatching(/^ok    .*fork is a clone of kartikangiras\/typeorm$/),
      "ok    the account behind the token can read and push to kartikangiras/typeorm (the account's rights, not proof of the token's)",
      "ok    a test push (git push --dry-run, nothing written) to kartikangiras/typeorm with the token was accepted",
      "ok    Pull requests: write is allowed for the token (a test pull request: 422, nothing created)",
      "ok    Actions: write is allowed for the token (a test workflow dispatch: 422, nothing created)",
      "ok    Pull requests: write (for comments) is allowed for the token (a test comment: 422, nothing created)",
      "ok    the token cannot write to typeorm/typeorm (push=false)",
      "ok    SonarQube project kartikangiras_typeorm is reachable",
      "ok    every required check passed",
    ]);
    // The model call, and the three probes GitHub refuses as invalid: nothing is created.
    expect(writes).toEqual(["POST /v1/messages", `POST ${R}/pulls`, `POST ${R}/actions/workflows/tests.yml/dispatches`, `POST ${R}/issues/7/comments`]);
    expect(methods.filter((m) => m === "GET").length).toBe(4);
    expect(auth.filter((a) => a !== undefined)).toEqual(Array(6).fill(`Bearer ${TOKEN}`)); // 3 reads, 3 probes; SonarQube gets no token
    expect(keys).toEqual([KEY]); // the model call carried the key, which is in this environment object and not in process.env
    expect(result.text).not.toContain(TOKEN);
    expect(result.text).not.toContain(KEY);
  });
  it("proves the push right with a dry run through the crew's own token header, and pushes nothing", async () => {
    const result = await check(settings());
    expect(result.code, result.text).toBe(0);
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]).toMatch(/^push --dry-run origin HEAD:refs\/heads\/pit-crew\/check-push-\d+ ::count=1 value=AUTHORIZATION: basic /);
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(pushes()[0]).toContain(`value=AUTHORIZATION: basic ${basic}`);
    expect(gitCalls().filter((line) => !line.startsWith("push") && !line.includes("count=unset"))).toEqual([]); // only the push gets the header
    expect(gitCalls().join("\n")).not.toContain("REAL PUSH");
    expect(result.text).not.toContain(basic);
  });
  it("fails when the test push is refused, with git's redacted message and the permissions the token needs", async () => {
    vi.stubEnv("SHIM_PUSH", "perm");
    const result = await check(settings());
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.includes("test push"))!;
    expect(line).toMatch(/^FAIL  a test push to kartikangiras\/typeorm with the token was refused: /);
    expect(line).toContain("Permission to kartikangiras/typeorm.git denied to kartikangiras.");
    expect(line).toContain("error: 403");
    expect(line).toContain("Contents and Workflows: read and write; Actions and Pull requests: read and write; only on kartikangiras/typeorm");
    expect(result.text).not.toContain(TOKEN);
    expect(result.text).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
    expect(result.text).toContain("ok    the account behind the token can read and push"); // the account's rights alone proved nothing
    expect(gitCalls().join("\n")).not.toContain("REAL PUSH");
  });
  it("names the permissions when the test push fails for another reason too", async () => {
    vi.stubEnv("SHIM_PUSH", "net");
    const result = await check(settings());
    expect(result.code).toBe(1);
    expect(result.text).toContain("Could not resolve host: github.com");
    expect(result.text).toContain("the crew's token needs Contents and Workflows");
  });
  it("does not test-push without a token or from a checkout that is not the fork", async () => {
    await check(settings({ GITHUB_TOKEN: undefined }));
    expect(pushes()).toEqual([]);
    await check(settings(), { forkDir: fork("https://github.com/typeorm/typeorm.git") });
    expect(pushes()).toEqual([]);
  });
  it("names the missing permission when a write probe is refused with 403", async () => {
    const denied = { status: 403, json: { message: "Resource not accessible by personal access token" } };
    const noPulls = await check(settings(), { routes: { ...good(), [`${R}/pulls`]: denied } });
    expect(noPulls.code).toBe(1);
    expect(noPulls.text).toContain("FAIL  the token lacks Pull requests: write: a test pull request answered 403");
    expect(noPulls.text).toContain("ok    Actions: write is allowed");
    const noActions = await check(settings(), { routes: { ...good(), [`${R}/actions/workflows/tests.yml/dispatches`]: denied } });
    expect(noActions.text).toContain("FAIL  the token lacks Actions: write: a test workflow dispatch answered 403");
    expect(noActions.text).not.toContain(TOKEN);
  });
  it("probes comments on an existing pull request of the fork: 422 is ok, 403 names the permission, a 2xx says what to remove", async () => {
    const comments = `${R}/issues/7/comments`;
    const denied = await check(settings(), { routes: { ...good(), [comments]: { status: 403, json: { message: "Resource not accessible by personal access token" } } } });
    expect(denied.code).toBe(1);
    expect(denied.text).toContain("FAIL  the token lacks Pull requests: write (for comments): a test comment answered 403 (set it in the token's settings on GitHub)");
    expect(denied.text).toContain("ok    Pull requests: write is allowed"); // the pull request probe is its own
    const made = await check(settings(), { routes: { ...good(), [comments]: { status: 201, json: {} } } });
    expect(made.code).toBe(1);
    expect(made.text).toContain("FAIL  a test comment answered 201: something was created; remove it by hand (a comment on pull request #7)");
    // Only the specific 422 counts: any other validation error, or a 404, proves nothing.
    const odd = await check(settings(), { routes: { ...good(), [comments]: { status: 422, json: { message: "Unprocessable" } } } });
    expect(odd.text).toContain("FAIL  a test comment answered 422 with an unexpected message, so Pull requests: write (for comments) is not proven");
    const gone = await check(settings(), { routes: { ...good(), [comments]: { status: 404 } } });
    expect(gone.text).toContain("FAIL  a test comment answered 404; Pull requests: write (for comments) is not proven");
    for (const r of [denied, made, odd, gone]) expect(r.text).not.toContain(TOKEN);
  });
  it("cannot probe comments when the fork has no pull request to read, and says so without failing the check", async () => {
    const none = await check(settings(), { routes: { ...good(), [`GET ${R}/pulls`]: { json: [] } } });
    expect(none.code).toBe(0);
    expect(none.text).toContain("warn  no pull request of kartikangiras/typeorm could be read, so Pull requests: write for comments is not proven");
    expect(writes.filter((w) => w.includes("/issues/"))).toEqual([]);
    const unreadable = await check(settings(), { routes: { ...good(), [`GET ${R}/pulls`]: { status: 500 } } });
    expect(unreadable.text).toContain("warn  no pull request");
  });
  it("does not put a pull request number that is not a positive integer into a path: it warns and makes no comment probe", async () => {
    for (const number of ["7/../../x", "../admin", 0, -3, 1.5, 1e300, null, "", "abc", {}]) {
      const before = writes.length;
      const result = await check(settings(), { routes: { ...good(), [`GET ${R}/pulls`]: { json: [{ number }] } } });
      const label = JSON.stringify(number);
      expect(result.code, label).toBe(0);
      expect(result.text, label).toContain("warn  no pull request of kartikangiras/typeorm could be read, so Pull requests: write for comments is not proven");
      expect(writes.slice(before).filter((w) => w.includes("/issues/")), label).toEqual([]);
    }
  });
  it("fails when GitHub says Actions is disabled, or a 422 says anything else, and a 404 proves nothing", async () => {
    const off = { status: 422, json: { message: "Actions has been disabled for this repository." } };
    const disabled = await check(settings(), { routes: { ...good(), [`${R}/actions/workflows/tests.yml/dispatches`]: off } });
    expect(disabled.code).toBe(1);
    expect(disabled.text).toContain("FAIL  GitHub Actions is disabled for kartikangiras/typeorm (GitHub's answer: {\"message\":\"Actions has been disabled for this repository.\"}); no run can start until it is enabled again.");
    expect(disabled.text).not.toContain("Actions: write is allowed");
    const offPulls = await check(settings(), { routes: { ...good(), [`${R}/pulls`]: off } });
    expect(offPulls.text).toContain("FAIL  GitHub Actions is disabled for kartikangiras/typeorm");
    const odd = await check(settings(), { routes: { ...good(), [`${R}/actions/workflows/tests.yml/dispatches`]: { status: 422, json: { message: "Workflow does not have 'workflow_dispatch' trigger" } } } });
    expect(odd.text).toContain("FAIL  a test workflow dispatch answered 422 with an unexpected message, so Actions: write is not proven (GitHub's answer: {\"message\":\"Workflow does not have 'workflow_dispatch' trigger\"})");
    const other = await check(settings(), { routes: { ...good(), [`${R}/pulls`]: { status: 422, json: { message: "Validation Failed", errors: [{ field: "base" }] } } } });
    expect(other.text).toContain("FAIL  a test pull request answered 422 with an unexpected message");
    const notFound = await check(settings(), { routes: { ...good(), [`${R}/pulls`]: { status: 404 } } });
    expect(notFound.text).toContain("FAIL  a test pull request answered 404; Pull requests: write is not proven");
    for (const r of [disabled, other, notFound]) expect(r.text).not.toContain(TOKEN);
  });
  it("fails when a probe creates something, saying to remove it by hand, and on any other answer", async () => {
    const made = await check(settings(), { routes: { ...good(), [`${R}/pulls`]: { status: 201, json: {} }, [`${R}/actions/workflows/tests.yml/dispatches`]: { status: 204 } } });
    expect(made.code).toBe(1);
    expect(made.text).toMatch(/FAIL  a test pull request answered 201: something was created; remove it by hand \(a branch or pull request named pit-crew\/check-none-\d+\)/);
    expect(made.text).toContain("FAIL  a test workflow dispatch answered 204: something was created");
    const odd = await check(settings(), { routes: { ...good(), [`${R}/pulls`]: { status: 500 } } });
    expect(odd.text).toContain("FAIL  a test pull request answered 500; Pull requests: write is not proven");
    expect(odd.text).not.toContain(TOKEN);
  });
  it("prints the limits it will use", async () => {
    expect((await check(settings({ MAX_JOBS: "40", BUDGET_USD: "7.5" }))).lines).toContain("info  MAX_JOBS=40 BUDGET_USD=7.5");
    const bad = await check(settings({ MAX_JOBS: "lots" }));
    expect(bad.code).toBe(1);
    expect(bad.text).toContain("FAIL  MAX_JOBS must be a whole number of at least 1");
    expect((await check(settings({ BUDGET_USD: "0" }))).text).toContain("FAIL  BUDGET_USD must be a number above 0");
  });
  it("fails for settings that are missing, naming them but never a value", async () => {
    const result = await check(settings({ OMEGA_MODEL: undefined, GITHUB_TOKEN: undefined }));
    expect(result.code).toBe(1);
    expect(result.text).toContain("FAIL  OMEGA_MODEL is not set (vendor:model)");
    expect(result.text).toContain("FAIL  GITHUB_TOKEN is not set");
    expect(writes).toEqual([]); // no model, no model call; and no GitHub write, whatever is missing
    expect((await check(settings({ OMEGA_MODEL: "claude" }))).text).toContain("FAIL  OMEGA_MODEL must be vendor:model");
    expect((await check(settings({ ANTHROPIC_API_KEY: undefined }))).text).toContain("FAIL  ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is not set (the model's key)");
    expect((await check(settings({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: "t" }))).code).toBe(0);
    expect((await check(settings({ OMEGA_MODEL: "my-vendor:m" }))).text).toContain("MY_VENDOR_API_KEY is not set");
    expect(keys).toEqual([]); // no key, no model call
  });
  it("names the key each vendor needs", () => {
    expect(modelKeyNames("anthropic:claude-sonnet-5-5")).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
    expect(modelKeyNames("openai:gpt-5")).toEqual(["OPENAI_API_KEY"]);
    expect(modelKeyNames("google:gemini")).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    expect(modelKeyNames("my-vendor:m")).toEqual(["MY_VENDOR_API_KEY"]);
  });
  it("fails when the model call fails, without printing the key", async () => {
    const refused = { ...good(), "/v1/messages": { status: 401, json: { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } } } };
    const result = await check(settings(), { routes: refused });
    expect(result.code).toBe(1);
    expect(result.text).toMatch(/FAIL  the model call failed: /);
    expect(result.text).not.toContain(KEY);
    expect(keys).toEqual([KEY]);
  });
  it("fails when tirion does not run, and only reports when `vortex status` does not", async () => {
    const noVersion = await check({ ...settings(), STAND_IN_FAIL: "version" });
    expect(noVersion.code).toBe(1);
    expect(noVersion.text).toContain("FAIL  tirion --version failed (exit 3): no such thing");
    const noVortex = await check({ ...settings(), STAND_IN_FAIL: "vortex" });
    expect(noVortex.code).toBe(0);
    expect(noVortex.text).toContain("info  tirion vortex status (report only): exit 4: vortex is not running");
    const missing = await check(settings({ TIRION_BIN: join(tmp(), "nothing-here") }));
    expect(missing.code).toBe(1);
    expect(missing.text).toMatch(/FAIL  tirion --version failed \(exit 1\)/);
  });
  it("does not hand the GitHub token to tirion", async () => {
    expect((await check(settings())).text).not.toContain("TOKEN LEAKED");
  });
  it("fails when the token cannot push to the fork, or is rejected, or cannot see it", async () => {
    const read = { ...good(), "/repos/kartikangiras/typeorm": { json: { permissions: { pull: true, push: false } } } };
    expect((await check(settings(), { routes: read })).text).toContain("FAIL  the account behind the token can read kartikangiras/typeorm but cannot push there (permissions: pull=true, push=false)");
    const rejected = { ...good(), "/repos/kartikangiras/typeorm": { status: 401 } };
    expect((await check(settings(), { routes: rejected })).text).toContain("FAIL  GitHub rejected the token (401)");
    const hidden = { ...good(), "/repos/kartikangiras/typeorm": { status: 404 } };
    expect((await check(settings(), { routes: hidden })).text).toContain("FAIL  could not read kartikangiras/typeorm with the token (status 404)");
    const nothing = { ...good(), "/repos/kartikangiras/typeorm": { json: {} } };
    expect((await check(settings(), { routes: nothing })).text).toContain("(permissions: pull=undefined, push=undefined)");
  });
  it("fails when the token could write to typeorm/typeorm, or it is not known that it cannot", async () => {
    const canWrite = { ...good(), "/repos/typeorm/typeorm": { json: { permissions: { pull: true, push: true } } } };
    const written = await check(settings(), { routes: canWrite });
    expect(written.code).toBe(1);
    expect(written.text).toContain("FAIL  THE TOKEN CAN WRITE TO typeorm/typeorm: use a token for the fork only");
    const admin = { ...good(), "/repos/typeorm/typeorm": { json: { permissions: { pull: true, push: false, admin: true } } } };
    expect((await check(settings(), { routes: admin })).code).toBe(1);
    const unclear = { ...good(), "/repos/typeorm/typeorm": { json: {} } };
    expect((await check(settings(), { routes: unclear })).text).toContain("has no clear permissions");
    const unseen = { ...good(), "/repos/typeorm/typeorm": { status: 404 } };
    const hiddenUpstream = await check(settings(), { routes: unseen });
    expect(hiddenUpstream.code).toBe(0);
    expect(hiddenUpstream.text).toContain("ok    the token cannot see typeorm/typeorm at all, so it cannot write there");
    const broken = { ...good(), "/repos/typeorm/typeorm": { status: 500 } };
    expect((await check(settings(), { routes: broken })).text).toContain("FAIL  could not check the token's rights on typeorm/typeorm (status 500)");
  });
  it("only warns when SonarQube cannot be reached, because the gate then fails with a finding that says so", async () => {
    const down = { ...good(), "/api/components/show": { status: 503 } };
    const result = await check(settings(), { routes: down });
    expect(result.code).toBe(0);
    expect(result.text).toContain("warn  SonarQube project kartikangiras_typeorm answered 503 (not required)");
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    routes = good();
    const out = collect();
    expect(await main(["--check"], { envFile: null, env: settings(), io: out.io, apiBase: base, sonarBase: dead, forkDir: fork() })).toBe(0);
    expect(out.text()).toMatch(/warn  SonarQube could not be reached \(not required\)/);
  });
  it("fails when the checkout is not the fork, without printing its address", async () => {
    const wrong = fork(`https://user:${TOKEN}@github.com/typeorm/typeorm.git`);
    const result = await check(settings(), { forkDir: wrong });
    expect(result.code).toBe(1);
    expect(result.text).toContain("FAIL  " + wrong + " is not a clone of kartikangiras/typeorm (its origin is not the fork)");
    expect(result.text).not.toContain("user:");
    expect(result.text).not.toContain(TOKEN);
    const missing = await check(settings(), { forkDir: join(tmp(), "nowhere") });
    expect(missing.text).toContain("is not a clone of kartikangiras/typeorm");
  });
  it("reads the settings from the file, with the real environment on top, and proves the file's key reaches the model", async () => {
    routes = good();
    keys = [];
    vi.stubEnv("ANTHROPIC_API_KEY", undefined as unknown as string);
    vi.stubEnv("ANTHROPIC_BASE_URL", undefined as unknown as string);
    const envFile = join(tmp(), "settings");
    writeFileSync(envFile, `OMEGA_MODEL=anthropic:claude-sonnet-5-5\nANTHROPIC_API_KEY=${KEY}\nANTHROPIC_BASE_URL=${base}\nGITHUB_TOKEN=${TOKEN}\nMAX_JOBS=12\n`);
    const out = collect();
    const code = await main(["--check"], { envFile, env: { TIRION_BIN: standIn(), PATH: process.env.PATH, MAX_JOBS: "25" }, io: out.io, apiBase: base, sonarBase: base, forkDir: fork() });
    expect(code, out.text()).toBe(0);
    expect(out.text()).toContain("MAX_JOBS=25 BUDGET_USD=15");
    expect(out.text()).toMatch(/ok    the model answered through the crew's provider/);
    expect(keys).toEqual([KEY]); // the key and the base URL were only in the settings file, not in process.env
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(out.text()).not.toContain(TOKEN);
    expect(out.text()).not.toContain(KEY);
  });
  it("gives tirion this process's environment and nothing from the settings file, and TIRION_BIN works from either", async () => {
    routes = good();
    const envFile = join(tmp(), "settings");
    const bin = standIn();
    writeFileSync(envFile, `FROM_ENV_FILE=only-in-the-file\nTIRION_BIN=${bin}\nOMEGA_MODEL=anthropic:claude-sonnet-5-5\nANTHROPIC_API_KEY=${KEY}\nANTHROPIC_BASE_URL=${base}\nGITHUB_TOKEN=${TOKEN}\n`);
    const out = collect();
    const own = { PATH: process.env.PATH }; // TIRION_BIN is only in the file here
    expect(await main(["--check"], { envFile, env: own, io: out.io, apiBase: base, sonarBase: base, forkDir: fork() }), out.text()).toBe(0);
    expect(out.text()).toContain("ok    tirion --version: tirion 0.5.0 (stand-in)");
    expect(out.text()).not.toContain("TOKEN LEAKED"); // the stand-in exits 9 if it sees FROM_ENV_FILE or GITHUB_TOKEN
    // The same value in the process's own environment does reach it (as when tirion is run by hand): the stand-in objects.
    const leaked = collect();
    expect(await main(["--check"], { envFile: null, env: { ...own, FROM_ENV_FILE: "x", TIRION_BIN: bin, OMEGA_MODEL: "anthropic:m", ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: base, GITHUB_TOKEN: TOKEN }, io: leaked.io, apiBase: base, sonarBase: base, forkDir: fork() })).toBe(1);
    expect(leaked.text()).toContain("tirion --version failed (exit 9)");
  });
});
