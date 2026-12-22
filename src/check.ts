import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { callAgent, modelFromEnv } from "./agents.ts";
import { FORK_DIR, FORK_URL, budgetFrom, maxJobsFrom } from "./config.ts";
import { GITHUB_API, OWNER, REPO, SONARCLOUD, checkBase } from "./github/rest.ts";
import { GitCheckout, TOKEN_PERMISSIONS, git } from "./git.ts";
import { tirionEnv } from "./tirion-launcher.ts";
import { redactSecrets, secretsOf } from "./util.ts";

const run = promisify(execFile);

export interface Io {
  out(line: string): void;
}

export interface CheckOptions {
  /** This process's environment with the settings file on top: for our own use (GitHub, Omega's model). */
  env: NodeJS.ProcessEnv;
  /**
   * This process's own environment, as when Tirion is run by hand: what Tirion gets, minus the GitHub token. Nothing loaded
   * from the settings file goes to Tirion, which signs in with its own stored credentials. Default process.env.
   */
  processEnv?: NodeJS.ProcessEnv;
  io: Io;
  fetch?: typeof fetch;
  /** For tests: a local server. The token goes to GitHub's API or to a loopback address only. */
  apiBase?: string;
  sonarBase?: string;
  /** The Mechanic's clone of the fork. Default `.work/fork`. */
  forkDir?: string;
}

type Level = "ok" | "FAIL" | "warn" | "info";

/** The vendor's key: `anthropic:claude-…` needs ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), and so on. */
export function modelKeyNames(model: string): string[] {
  const vendor = model.split(":")[0]!.toLowerCase();
  if (vendor === "anthropic") return ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
  if (vendor === "google" || vendor === "gemini") return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
  return [`${vendor.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`];
}

async function program(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; text: string }> {
  try {
    const { stdout, stderr } = await run(bin, args, { env: tirionEnv(env), timeout: 60_000, maxBuffer: 1024 * 1024 });
    return { code: 0, text: `${stdout}${stderr}` };
  } catch (error) {
    const e = error as { code?: number | string; stdout?: string; stderr?: string; message: string };
    return { code: typeof e.code === "number" ? e.code : 1, text: `${e.stdout ?? ""}${e.stderr ?? ""}` || e.message };
  }
}

/**
 * One very short call through the provider the crew builds (`modelFromEnv`, the one `realDeps` gives the agents): it proves the
 * key reaches Omega from the settings file. Reports the cost; never the key (and `say` redacts every key in the environment).
 */
async function probeModel(env: NodeJS.ProcessEnv, say: (level: Level, text: string) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      callAgent(modelFromEnv(env), { name: "Check", instructions: "Answer with the single word OK." }, "ping"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer within 90 seconds")), 90_000);
      }),
    ]);
    say("ok", `the model answered through the crew's provider (cost $${answer.costUsd.toFixed(5)})`);
  } catch (error) {
    say("FAIL", `the model call failed: ${(error as Error).message.slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
  }
}

const firstLines = (text: string, lines = 3): string => text.trim().split("\n").slice(0, lines).join(" | ").slice(0, 300);

interface RepoAnswer {
  permissions?: { pull?: boolean; push?: boolean; admin?: boolean; maintain?: boolean };
}

/**
 * Everything the crew needs, checked without writing anything: the keys are set (never printed), Tirion runs, the token reads
 * and pushes to the fork and cannot write to the upstream typeorm/typeorm, SonarQube is reachable, the checkout is the fork.
 * Returns 0 when every required check passed and 1 otherwise. SonarQube and `tirion vortex status` only report.
 */
export async function runCheck(options: CheckOptions): Promise<number> {
  const { env, io } = options;
  const secrets = secretsOf(env);
  const doFetch = options.fetch ?? fetch;
  let failed = 0;
  const say = (level: Level, text: string) => {
    if (level === "FAIL") failed++;
    io.out(`${level.padEnd(4)}  ${redactSecrets(text, secrets)}`);
  };

  // 1. Settings. Names only, never values.
  const model = env.OMEGA_MODEL?.trim();
  if (!model) say("FAIL", "OMEGA_MODEL is not set (vendor:model)");
  else if (!model.includes(":")) say("FAIL", "OMEGA_MODEL must be vendor:model");
  else {
    say("ok", "OMEGA_MODEL is set");
    const names = modelKeyNames(model);
    const have = names.find((name) => env[name]?.trim());
    if (have) {
      say("ok", `${have} is set`);
      await probeModel(env, say);
    } else say("FAIL", `${names.join(" or ")} is not set (the model's key)`);
  }
  const token = env.GITHUB_TOKEN?.trim();
  if (!token) say("FAIL", "GITHUB_TOKEN is not set");
  else say("ok", "GITHUB_TOKEN is set");
  try {
    say("info", `MAX_JOBS=${maxJobsFrom(env)} BUDGET_USD=${budgetFrom(env)}`);
  } catch (error) {
    say("FAIL", (error as Error).message);
  }

  // 2. Tirion.
  const bin = env.TIRION_BIN?.trim() || "tirion";
  const own = options.processEnv ?? process.env;
  const version = await program(bin, ["--version"], own);
  if (version.code === 0) say("ok", `tirion --version: ${firstLines(version.text, 1)}`);
  else say("FAIL", `tirion --version failed (exit ${version.code}): ${firstLines(version.text, 1)}`);
  const vortex = await program(bin, ["vortex", "status"], own);
  say("info", `tirion vortex status (report only): exit ${vortex.code}: ${firstLines(vortex.text)}`);

  // 3. The checkout.
  const forkDir = options.forkDir ?? FORK_DIR;
  const origin = (await git(forkDir, ["remote", "get-url", "origin"], true)).trim();
  const isFork = FORK_URL.test(origin);
  if (isFork) say("ok", `${forkDir} is a clone of ${OWNER}/${REPO}`);
  else say("FAIL", `${forkDir} is not a clone of ${OWNER}/${REPO} (its origin is not the fork)`); // the URL is not printed: it could hold a credential

  // 4. GitHub, read-only requests.
  if (token) {
    const api = checkBase("apiBase", options.apiBase ?? GITHUB_API, GITHUB_API);
    const get = async (path: string): Promise<{ status: number; body: RepoAnswer | null }> => {
      try {
        const res = await doFetch(`${api}${path}`, {
          headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "pit-crew", "x-github-api-version": "2022-11-28" },
          signal: AbortSignal.timeout(30_000),
        });
        return { status: res.status, body: res.ok ? ((await res.json()) as RepoAnswer) : null };
      } catch {
        return { status: 0, body: null };
      }
    };
    const fork = await get(`/repos/${OWNER}/${REPO}`);
    // These are the rights of the account behind the token, not of a fine-grained token: the test push below is the proof.
    if (fork.status === 200 && fork.body?.permissions?.pull && fork.body.permissions.push) say("ok", `the account behind the token can read and push to ${OWNER}/${REPO} (the account's rights, not proof of the token's)`);
    else if (fork.status === 200) say("FAIL", `the account behind the token can read ${OWNER}/${REPO} but cannot push there (permissions: pull=${fork.body?.permissions?.pull}, push=${fork.body?.permissions?.push})`);
    else if (fork.status === 401) say("FAIL", "GitHub rejected the token (401)");
    else say("FAIL", `could not read ${OWNER}/${REPO} with the token (${fork.status === 0 ? "no answer" : `status ${fork.status}`})`);

    // The proof of the push right: git's own dry run, as the crew pushes, to a branch name that is never created.
    if (isFork) {
      try {
        await new GitCheckout(forkDir, token).checkPush(`pit-crew/check-push-${Date.now()}`);
        say("ok", `a test push (git push --dry-run, nothing written) to ${OWNER}/${REPO} with the token was accepted`);
      } catch (error) {
        const text = (error as Error).message.replace(/\s*\n\s*/g, " | ").slice(0, 700);
        say("FAIL", `a test push to ${OWNER}/${REPO} with the token was refused: ${text}${text.includes(TOKEN_PERMISSIONS) ? "" : ` | the crew's token needs ${TOKEN_PERMISSIONS}`}`);
      }
    }

    // Write permissions, proved without writing: a request GitHub checks the permission for and then refuses as invalid
    // (422, nothing created) because the names cannot exist. Merging needs Contents and Pull requests write, so these two
    // plus the dry-run push above cover every write the crew makes.
    const none = `pit-crew/check-none-${Date.now()}`;
    // Only a validation error about the missing branch or ref counts as proof: a 422 can also say Actions is disabled.
    const probe = async (label: string, permission: string, path: string, body: object, proof: RegExp, made = `a branch or pull request named ${none}`) => {
      let status = 0;
      let answer = "";
      try {
        const res = await doFetch(`${api}${path}`, {
          method: "POST",
          headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "pit-crew", "x-github-api-version": "2022-11-28" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        status = res.status;
        answer = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
      } catch {
        status = 0;
      }
      if (status === 422 && /Actions has been disabled/i.test(answer)) say("FAIL", `GitHub Actions is disabled for ${OWNER}/${REPO} (GitHub's answer: ${answer}); no run can start until it is enabled again.`);
      else if (status === 422 && proof.test(answer)) say("ok", `${permission} is allowed for the token (${label}: 422, nothing created)`);
      else if (status === 422) say("FAIL", `${label} answered 422 with an unexpected message, so ${permission} is not proven (GitHub's answer: ${answer})`);
      else if (status === 403) say("FAIL", `the token lacks ${permission}: ${label} answered 403 (set it in the token's settings on GitHub)`);
      else if (status >= 200 && status < 300) say("FAIL", `${label} answered ${status}: something was created; remove it by hand (${made})`);
      else say("FAIL", `${label} answered ${status === 0 ? "nothing" : status}; ${permission} is not proven`);
    };
    await probe("a test pull request", "Pull requests: write", `/repos/${OWNER}/${REPO}/pulls`, { title: "pit-crew check", head: `${OWNER}:${none}`, base: "master" }, /\bhead\b/i);
    await probe("a test workflow dispatch", "Actions: write", `/repos/${OWNER}/${REPO}/actions/workflows/tests.yml/dispatches`, { ref: none }, /No ref found for/i);
    // Comments: an empty comment on a pull request that exists is refused as invalid (a missing body) once the permission is
    // checked. Needs one pull request of the fork, which a read finds; with none yet, the probe says so and cannot prove it.
    let existing: number | null = null;
    try {
      const res = await doFetch(`${api}/repos/${OWNER}/${REPO}/pulls?state=all&per_page=1`, {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "pit-crew", "x-github-api-version": "2022-11-28" },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) {
        // The number goes into a URL path: only a positive safe integer is accepted, anything else counts as no pull request found.
        const number = Number(((await res.json()) as { number?: unknown }[])[0]?.number);
        existing = Number.isSafeInteger(number) && number > 0 ? number : null;
      }
    } catch {
      existing = null;
    }
    if (existing === null) say("warn", `no pull request of ${OWNER}/${REPO} could be read, so Pull requests: write for comments is not proven`);
    else await probe("a test comment", "Pull requests: write (for comments)", `/repos/${OWNER}/${REPO}/issues/${existing}/comments`, {}, /IssueComment|\bbody\b/i, `a comment on pull request #${existing}`);

    const upstream = await get("/repos/typeorm/typeorm");
    const rights = upstream.body?.permissions;
    if (upstream.status === 200 && rights && rights.push === false && !rights.admin && !rights.maintain) say("ok", "the token cannot write to typeorm/typeorm (push=false)");
    else if (upstream.status === 200 && rights?.push) say("FAIL", "THE TOKEN CAN WRITE TO typeorm/typeorm: use a token for the fork only");
    else if (upstream.status === 200) say("FAIL", "GitHub's answer for typeorm/typeorm has no clear permissions, so it is not known that the token cannot write there");
    else if (upstream.status === 404) say("ok", "the token cannot see typeorm/typeorm at all, so it cannot write there");
    else say("FAIL", `could not check the token's rights on typeorm/typeorm (${upstream.status === 0 ? "no answer" : `status ${upstream.status}`})`);
  }

  // 5. SonarQube, the public API; a failure here only warns, because the gate then fails with a finding that says so.
  try {
    const sonar = checkBase("sonarBase", options.sonarBase ?? SONARCLOUD, SONARCLOUD);
    const res = await doFetch(`${sonar}/api/components/show?component=kartikangiras_typeorm`, { signal: AbortSignal.timeout(30_000) });
    say(res.ok ? "ok" : "warn", res.ok ? "SonarQube project kartikangiras_typeorm is reachable" : `SonarQube project kartikangiras_typeorm answered ${res.status} (not required)`);
  } catch (error) {
    say("warn", `SonarQube could not be reached (not required): ${(error as Error).message}`);
  }

  io.out(failed === 0 ? "ok    every required check passed" : `FAIL  ${failed} required check(s) failed`);
  return failed === 0 ? 0 : 1;
}
