import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import type { CheckoutPort } from "./types.ts";
import { redactSecrets } from "./util.ts";

const run = promisify(execFile);

/** The base64 form of the credentials git sends, which an error message could carry as well as the token itself. */
const basicAuth = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

/**
 * The token for one call, in that call's environment only (git 2.31 or later): `http.https://github.com/.extraheader`.
 * Never on the command line, where it would show in `ps` and in an error message.
 */
function tokenEnv(token: string): Record<string, string> {
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0; // keep entries someone else set
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "http.https://github.com/.extraheader",
    [`GIT_CONFIG_VALUE_${n}`]: `AUTHORIZATION: basic ${basicAuth(token)}`,
  };
}

/**
 * Run git in `cwd`. Never reads the user's global config, so the same call behaves the same everywhere.
 * With a `token` (the push call only) git is given it as an extra header; every error is redacted of it.
 */
export async function git(cwd: string, args: string[], allowFail = false, token?: string): Promise<string> {
  try {
    const { stdout } = await run("git", args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...(token ? tokenEnv(token) : {}) },
    });
    return stdout;
  } catch (error) {
    if (allowFail) return "";
    const detail = (error as { stderr?: string }).stderr || String(error);
    const secrets = token ? [`AUTHORIZATION: basic ${basicAuth(token)}`, basicAuth(token), token] : [];
    throw new Error(redactSecrets(`git ${args.join(" ")} failed: ${detail}`, secrets));
  }
}

/** What the crew's token needs on GitHub. */
export const TOKEN_PERMISSIONS = "Contents and Workflows: read and write; Actions and Pull requests: read and write; only on kartikangiras/typeorm";

/** A refused push: 403, or "Permission to … denied". */
export const isPermissionError = (message: string): boolean => /\b403\b|Permission to .* denied/i.test(message);

/** A permission error says whose it is: the token's, and what it needs. */
export function withPermissionHint(error: Error): Error {
  if (!isPermissionError(error.message)) return error;
  return new Error(`${error.message}\nGitHub refused the push: this is the token's permissions. The crew's token needs ${TOKEN_PERMISSIONS}.`);
}

const IDENTITY = ["-c", "user.name=Pit Crew", "-c", "user.email=pit-crew@users.noreply.invalid"];

/** The Mechanic's own checkout of the fork. Plain git: Tirion never commits, pushes or needs the network. */
export class GitCheckout implements CheckoutPort {
  private readonly path: string;
  private readonly token: string | undefined;

  /** `token` is for the push to GitHub only. Without one, pushes work as before (the fake tests push to local bare repositories). */
  constructor(path: string, token?: string) {
    this.path = resolvePath(path); // dir() goes to other processes as their working directory
    this.token = token;
  }

  dir(): string {
    return this.path;
  }

  private async remoteHas(branch: string): Promise<boolean> {
    return (await git(this.path, ["ls-remote", "--heads", "origin", branch])).trim() !== "";
  }

  private async currentBranch(): Promise<string> {
    return (await git(this.path, ["rev-parse", "--abbrev-ref", "HEAD"], true)).trim();
  }

  async prepareBranch(branch: string, base: string): Promise<void> {
    if ((await this.currentBranch()) === branch) return; // Tirion may already have edited here
    // Leftovers of an earlier experiment must not end up in this one.
    await git(this.path, ["reset", "--hard", "--quiet"], true);
    await git(this.path, ["clean", "-fd", "--quiet"]);
    await git(this.path, ["fetch", "--quiet", "origin"]);
    if (await this.remoteHas(branch)) {
      await git(this.path, ["checkout", "--quiet", "-B", branch, `origin/${branch}`]);
      return;
    }
    const local = (await git(this.path, ["branch", "--list", branch])).trim() !== "";
    if (local) {
      await git(this.path, ["checkout", "--quiet", branch]);
      return;
    }
    const start = (await this.remoteHas(base)) ? `origin/${base}` : base;
    await git(this.path, ["checkout", "--quiet", "-B", branch, start]);
  }

  async diff(branch: string, base: string): Promise<string> {
    await git(this.path, ["fetch", "--quiet", "origin"]);
    const head = (await this.remoteHas(branch)) ? `origin/${branch}` : branch;
    const from = (await this.remoteHas(base)) ? `origin/${base}` : base;
    return git(this.path, ["diff", `${from}...${head}`]);
  }

  async commitAndPush(branch: string, message: string): Promise<boolean> {
    await git(this.path, ["add", "-A"]);
    const dirty = (await git(this.path, ["status", "--porcelain"])).trim() !== "";
    if (dirty) await git(this.path, [...IDENTITY, "commit", "--quiet", "-m", message]);
    try {
      await git(this.path, ["push", "--quiet", "origin", `${branch}:${branch}`], false, this.token);
    } catch (error) {
      throw withPermissionHint(error as Error);
    }
    return dirty;
  }

  /**
   * Proves the push right the way the crew pushes: `git push --dry-run` of HEAD to a throwaway branch name, with the token
   * in the extra header. Nothing is written, but GitHub's receive-pack still has to accept the token. Throws git's
   * (redacted) message, with the list of permissions when it is a permission error.
   */
  async checkPush(throwaway: string): Promise<void> {
    try {
      await git(this.path, ["push", "--dry-run", "origin", `HEAD:refs/heads/${throwaway}`], false, this.token);
    } catch (error) {
      throw withPermissionHint(error as Error);
    }
  }
}

export const hasGit = (path: string): boolean => existsSync(`${path}/.git`);
