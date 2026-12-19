import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runFakeTirionChild } from "../src/fakes/tirion-child-run.ts";
import { assertSessionId, childPaths, readJson, readJsonLines, resolveInside } from "../src/util.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pitcrew-paths-"));
  roots.push(dir);
  return dir;
};

describe("resolveInside", () => {
  const root = join(tmpdir(), "pitcrew-root");
  it("accepts a path inside the root, and the root itself", () => {
    expect(resolveInside(root, join(root, "a", "b.json"))).toBe(join(root, "a", "b.json"));
    expect(resolveInside(root, root)).toBe(root);
  });
  it("refuses `..` escapes, a sibling with the same prefix and an absolute path elsewhere", () => {
    expect(() => resolveInside(root, join(root, "..", "elsewhere"))).toThrow(/outside/);
    expect(() => resolveInside(root, `${root}${sep}a${sep}..${sep}..${sep}x`)).toThrow(/outside/);
    expect(() => resolveInside(root, `${root}-sibling${sep}file`)).toThrow(/outside/);
    expect(() => resolveInside(root, sep + join("etc", "passwd"))).toThrow(/outside/);
  });
});

describe("assertSessionId", () => {
  it("accepts Tirion's ids", () => {
    for (const id of ["s", "exp-001.mechanic_1", "0abc", "a".repeat(128)]) expect(assertSessionId(id)).toBe(id);
  });
  it("refuses separators, a bad start, a bad length and non-strings", () => {
    for (const id of ["../x", "a/b", "a\\b", "", "-a", ".a", "a b", "é", "a".repeat(129)]) expect(() => assertSessionId(id)).toThrow(/invalid session id/);
    expect(() => assertSessionId(undefined as unknown as string)).toThrow(/invalid session id/);
  });
});

describe("childPaths", () => {
  it("builds the four paths inside the root", () => {
    const root = tmp();
    const paths = childPaths({ sessionId: "s1", stateDir: join(root, "state"), resultFile: join(root, "r.json") }, root);
    expect(paths).toEqual({
      sessionFile: join(root, "state", "sessions", "s1.json"),
      lock: join(root, "state", "locks", "s1.pid"),
      logFile: join(root, "state", "sessions.jsonl"),
      resultFile: join(root, "r.json"),
    });
  });
  it("refuses a state dir or result file outside the root and a bad session id", () => {
    const root = tmp();
    const ok = { sessionId: "s1", stateDir: join(root, "state"), resultFile: join(root, "r.json") };
    expect(() => childPaths({ ...ok, resultFile: join(root, "..", "r.json") }, root)).toThrow(/outside/);
    expect(() => childPaths({ ...ok, stateDir: join(root, "..", "state") }, root)).toThrow(/outside/);
    expect(() => childPaths({ ...ok, sessionId: "../x" }, root)).toThrow(/invalid session id/);
  });
});

describe("runFakeTirionChild, in-process", () => {
  const script = fileURLToPath(new URL("../src/fakes/scenario-script.ts", import.meta.url));
  const argsIn = (dir: string, extra: object = {}) => ({
    sessionId: "sess-1",
    prompt: "Split the oracle job",
    cwd: join(dir, "checkout"),
    resultFile: join(dir, "results", "sess-1.result.json"),
    stateDir: join(dir, "state"),
    script,
    delayMs: 0,
    ...extra,
  });
  const events = (dir: string) => readJsonLines<{ type: string; sessionId: string }>(join(dir, "state", "sessions.jsonl"));

  it("runs a session: session file, start and finish logged, lock removed, result in Tirion's shape", async () => {
    const dir = tmp();
    expect(await runFakeTirionChild(argsIn(dir), dir)).toBe(0);
    expect(readJson(join(dir, "state", "sessions", "sess-1.json"))).toMatchObject({ sessionId: "sess-1", startedBy: process.pid });
    expect(events(dir).map((e) => [e.type, e.sessionId])).toEqual([["start", "sess-1"], ["finish", "sess-1"]]);
    expect(existsSync(join(dir, "state", "locks", "sess-1.pid"))).toBe(false);
    expect(readJson(join(dir, "results", "sess-1.result.json"))).toEqual({
      exit_code: 0,
      outcome: { status: "completed" },
      tools: { calls: 2, successes: 2, errors: 0, denials: 0 },
      usage: { turn: { estimated_usd_micros: 72_000 } },
    });
    expect(readFileSync(join(dir, "checkout", "split.marker"), "utf8")).toMatch(/split/);
  });
  it("logs resume when the same id runs again", async () => {
    const dir = tmp();
    await runFakeTirionChild(argsIn(dir), dir);
    await runFakeTirionChild(argsIn(dir), dir);
    expect(events(dir).map((e) => e.type)).toEqual(["start", "finish", "resume", "finish"]);
  });
  it("refuses a result file outside the root with code 1, a message on stderr and nothing written", async () => {
    const dir = tmp();
    const other = tmp();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await runFakeTirionChild(argsIn(dir, { resultFile: join(other, "r.json") }), dir)).toBe(1);
      expect(write).toHaveBeenCalledWith(expect.stringMatching(/tirion-child: refused: path .* is outside/));
    } finally {
      write.mockRestore();
    }
    expect(existsSync(join(dir, "state"))).toBe(false);
    expect(existsSync(join(other, "r.json"))).toBe(false);
  });
});

describe("the fake Tirion child", () => {
  it("exits 1 and writes nothing when the result file is outside the temp directory", () => {
    const dir = tmp();
    const outside = join(process.cwd(), ".work", `refused-${process.pid}.json`);
    const child = fileURLToPath(new URL("../src/fakes/tirion-child.ts", import.meta.url));
    const args = { sessionId: "s", prompt: "x", cwd: dir, resultFile: outside, stateDir: join(dir, "state"), script: join(dir, "none.ts"), delayMs: 0 };
    const out = spawnSync(process.execPath, [child, JSON.stringify(args)], { encoding: "utf8" });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/refused: path .* is outside/);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(dir, "state"))).toBe(false);
  });
});
