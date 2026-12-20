import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitCheckout, TOKEN_PERMISSIONS, git } from "../src/git.ts";

const TOKEN = "ghp_SECRETtoken0123456789abcdef";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const HEADER = `AUTHORIZATION: basic ${BASIC}`;

const roots: string[] = [];
let log = "";
let work = "";

// A `git` that notes what each call was given (its arguments and its GIT_CONFIG_* environment), then runs the real one.
// With PITCREW_SHIM_FAIL set, a push fails the way a rejected one does, with the header in its stderr.
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "pitcrew-git-token-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  log = join(root, "calls.log");
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
echo "$* ::count=\${GIT_CONFIG_COUNT-unset} key=\${GIT_CONFIG_KEY_0-} value=\${GIT_CONFIG_VALUE_0-}" >> "${log}"
case " $* " in
  *" push "*) if [ "$PITCREW_SHIM_FAIL" = 403 ]; then echo "remote: Permission to kartikangiras/typeorm.git denied to kartikangiras." >&2; echo "fatal: unable to access 'https://github.com/kartikangiras/typeorm.git/': The requested URL returned error: 403 \${GIT_CONFIG_VALUE_0}" >&2; exit 128; fi
    if [ -n "$PITCREW_SHIM_FAIL" ]; then echo "fatal: unable to access with \${GIT_CONFIG_VALUE_0} / ${TOKEN} / ${BASIC}" >&2; exit 128; fi ;;
esac
exec "${real}" "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("GIT_CONFIG_COUNT", undefined as unknown as string);
  work = join(root, "work");
  const origin = join(root, "origin.git");
  const real2 = (args: string[], cwd = root) => execFileSync(real, args, { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }); // not the user's config (signing, hooks)
  real2(["init", "--bare", "--quiet", origin]);
  real2(["clone", "--quiet", origin, work]);
  real2(["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "--allow-empty", "-q", "-m", "first"], work);
  real2(["push", "-q", "origin", "HEAD:refs/heads/master"], work);
  writeFileSync(log, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);

describe("pushing with a token", () => {
  it("gives only the push the header, through that call's environment and never the command line", async () => {
    const checkout = new GitCheckout(work, TOKEN);
    await checkout.prepareBranch("split-oracle", "master");
    writeFileSync(join(work, "a.txt"), "x");
    expect(await checkout.commitAndPush("split-oracle", "change")).toBe(true);
    const all = calls();
    const withHeader = all.filter((line) => !line.includes("count=unset"));
    expect(withHeader).toHaveLength(1);
    expect(withHeader[0]).toContain("push --quiet origin split-oracle:split-oracle");
    expect(withHeader[0]).toContain(`count=1 key=http.https://github.com/.extraheader value=${HEADER}`);
    expect(withHeader[0]!.split(" ::")[0]).not.toContain(TOKEN);
    expect(withHeader[0]!.split(" ::")[0]).not.toContain(BASIC);
    expect(all.length).toBeGreaterThan(4); // fetch, ls-remote, add, commit, … all ran without it
    for (const line of all.filter((l) => !l.startsWith("push"))) expect(line).toContain("count=unset");
  });
  it("keeps the entries that were already in GIT_CONFIG_COUNT", async () => {
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.abbrev");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "9");
    await git(work, ["status"], false, TOKEN);
    expect(calls()[0]).toContain("count=2 key=core.abbrev value=9");
  });
  it("without a token, behaves as before: no header, pushes work", async () => {
    const checkout = new GitCheckout(work);
    await checkout.prepareBranch("plain", "master");
    writeFileSync(join(work, "b.txt"), "y");
    await checkout.commitAndPush("plain", "plain change");
    for (const line of calls()) expect(line).toContain("count=unset");
  });
  it("puts neither the token nor its base64 form in the error of a failing push", async () => {
    vi.stubEnv("PITCREW_SHIM_FAIL", "1");
    const checkout = new GitCheckout(work, TOKEN);
    await checkout.prepareBranch("failing", "master");
    writeFileSync(join(work, "c.txt"), "z");
    const error = await checkout.commitAndPush("failing", "change").catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("git push --quiet origin failing:failing failed");
    expect(message).toContain("unable to access with [redacted]");
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(BASIC);
  });
  it("says a refused push (403) is the token's permissions, and lists what it needs", async () => {
    vi.stubEnv("PITCREW_SHIM_FAIL", "403");
    const checkout = new GitCheckout(work, TOKEN);
    await checkout.prepareBranch("denied", "master");
    writeFileSync(join(work, "d.txt"), "z");
    const message = ((await checkout.commitAndPush("denied", "change").catch((e: Error) => e)) as Error).message;
    expect(message).toContain("Permission to kartikangiras/typeorm.git denied");
    expect(message).toContain("this is the token's permissions");
    expect(message).toContain(TOKEN_PERMISSIONS);
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(BASIC);
    // Another failure is not called a permission problem.
    vi.stubEnv("PITCREW_SHIM_FAIL", "1");
    const other = ((await checkout.commitAndPush("denied", "again").catch((e: Error) => e)) as Error).message;
    expect(other).not.toContain("token's permissions");
  });
  it("checks the push right with a dry run to a throwaway branch: the header goes along and nothing is pushed", async () => {
    const origin = join(work, "..", "origin.git");
    const refs = () => execFileSync("git", ["--git-dir", origin, "for-each-ref"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    const before = refs();
    await new GitCheckout(work, TOKEN).checkPush("pit-crew/check-push-1");
    const push = calls().filter((line) => line.startsWith("push"));
    expect(push).toHaveLength(1);
    expect(push[0]).toContain("push --dry-run origin HEAD:refs/heads/pit-crew/check-push-1");
    expect(push[0]).toContain(`count=1 key=http.https://github.com/.extraheader value=${HEADER}`);
    expect(refs()).toBe(before); // the branch was never created
    vi.stubEnv("PITCREW_SHIM_FAIL", "403");
    const refused = ((await new GitCheckout(work, TOKEN).checkPush("pit-crew/check-push-2").catch((e: Error) => e)) as Error).message;
    expect(refused).toContain(TOKEN_PERMISSIONS);
    expect(refused).not.toContain(TOKEN);
    expect(refused).not.toContain(BASIC);
  });
  it("redacts a token that is in the arguments or in the error text of a command that has no stderr", async () => {
    const error = await git(work, ["push", TOKEN, BASIC, "--bogus-flag-without-stderr-capture"], false, TOKEN).catch((e: Error) => e);
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as Error).message).not.toContain(BASIC);
    expect((error as Error).message).toContain("[redacted]");
    // An error with no stderr falls back to the error's own text, which holds the command line.
    vi.stubEnv("PATH", "/nonexistent");
    const missing = await git(work, ["push", TOKEN], false, TOKEN).catch((e: Error) => e);
    expect((missing as Error).message).toContain("[redacted]");
    expect((missing as Error).message).not.toContain(TOKEN);
  });
  it("still returns an empty string when a call that may fail does", async () => {
    expect(await git(work, ["no-such-command"], true, TOKEN)).toBe("");
  });
});
