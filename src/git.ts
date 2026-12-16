import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { CheckoutPort } from "./types.ts";

const run = promisify(execFile);

/** Run git in `cwd`. Never reads the user's global config, so the same call behaves the same everywhere. */
export async function git(cwd: string, args: string[], allowFail = false): Promise<string> {
  try {
    const { stdout } = await run("git", args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (error) {
    if (allowFail) return "";
    throw new Error(`git ${args.join(" ")} failed: ${(error as { stderr?: string }).stderr ?? String(error)}`);
  }
}

const IDENTITY = ["-c", "user.name=Pit Crew", "-c", "user.email=pit-crew@users.noreply.invalid"];

/** The Mechanic's own checkout of the fork. Plain git: Tirion never commits, pushes or needs the network. */
export class GitCheckout implements CheckoutPort {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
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
    await git(this.path, ["push", "--quiet", "origin", `${branch}:${branch}`]);
    return dirty;
  }
}

export const hasGit = (path: string): boolean => existsSync(`${path}/.git`);
