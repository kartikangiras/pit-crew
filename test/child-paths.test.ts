import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertSessionId, childPaths, resolveInside } from "../src/util.ts";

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
