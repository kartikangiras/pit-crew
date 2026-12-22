import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GateResult, GitHubPort, JobInfo, PullRequest, RunInfo } from "../types.ts";
import { redactSecrets, sleep as realSleep } from "../util.ts";

const run = promisify(execFile);

export const OWNER = "kartikangiras";
export const REPO = "typeorm";
export const BASE_BRANCH = "master";
export const GITHUB_API = "https://api.github.com";
export const SONARCLOUD = "https://sonarcloud.io";
const SONAR_PROJECT = "kartikangiras_typeorm";
const SONAR_ORGANIZATION = "kartikangiras";
const GATE_CHECK = "sonarqube"; // workflow pit-crew-gate, job sonarqube
const MAX_PAGES = 100;
const MAX_DISPATCHES = 3;

export interface RestOptions {
  /** Default: the GITHUB_TOKEN environment variable. Never logged, never in an error message. */
  token?: string;
  /** Only kartikangiras/typeorm is accepted; anything else is refused at construction. */
  owner?: string;
  repo?: string;
  /** For tests: a local server. Only https://api.github.com and a loopback address are accepted, because the token goes there. */
  apiBase?: string;
  sonarBase?: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** At most one list-runs request in this time. Default 30 seconds. */
  listEveryMs?: number;
  /** Attempts for one request, the first included. Default 5. */
  maxAttempts?: number;
  /** The most time all waits for one request may add up to. Default 2 minutes. */
  maxWaitMs?: number;
  /** After a dispatch that failed without an answer, how long to wait before looking for its run. Default 15 seconds. */
  dispatchCheckMs?: number;
  /** Comments and closing are only for pull requests whose head branch starts with `<prefix>/`. Default `pit-crew`. */
  branchPrefix?: string;
}

// The fields of GitHub's JSON that are read.
interface RawRun {
  id: number;
  display_title?: string;
  html_url: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
}
export interface RawJob {
  name: string;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  conclusion?: string | null;
  steps?: { name: string; conclusion: string | null }[];
}
/** A job as GitHub's jobs API lists it, as the crew reads it. Also used to read saved runs, so the two never differ. */
export function toJobInfo(job: RawJob): JobInfo {
  return {
    name: job.name,
    createdAt: job.created_at,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    conclusion: job.conclusion ?? null,
    failedStep: (job.steps ?? []).find((step) => step.conclusion === "failure")?.name ?? null,
  };
}

interface RawArtifact {
  id: number;
  name: string;
  expired?: boolean;
}
interface RawSuite {
  app?: { slug?: string } | null;
}
interface RawPull {
  created_at?: string;
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}
interface RawCheck {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}
interface RawIssue {
  severity: string;
  rule: string;
  message: string;
  component: string;
  line?: number;
}

/** The fine-grained token permission a call needs, by its path. */
export function permissionFor(method: string, path: string): string {
  const write = method === "GET" ? "read" : "write";
  if (/\/pulls(\/|$)/.test(path) || /\/issues\/\d+\/comments/.test(path)) return `Pull requests: ${write}`;
  if (/\/actions\//.test(path)) return `Actions: ${write}`;
  if (/\/check-runs/.test(path)) return "Checks: read";
  return `Contents: ${write}`;
}

/** A request that may have been carried out although we got no answer (a 5xx or a reset). Repeating it blindly could do it twice. */
class UncertainRequestError extends Error {}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function loopback(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

/** The origin of `value`, if it is the official one or a loopback address (a test server); the token goes there. */
export function checkBase(name: string, value: string, official: string): string {
  const url = new URL(value);
  if (url.origin !== official && !loopback(url)) throw new Error(`${name} must be ${official} or a loopback address, not ${url.origin}`);
  return url.origin;
}

/**
 * The `rel="next"` URL of a Link header, read by scanning (indexOf), not by a regular expression that could backtrack:
 * `<url>; rel="next", <url>; rel="last"`. Each entry is `<url>` followed by `;`-separated parameters up to the next comma.
 */
export function nextLink(header: string | null): string | null {
  let at = 0;
  const text = header ?? "";
  for (;;) {
    const open = text.indexOf("<", at);
    const close = open < 0 ? -1 : text.indexOf(">", open + 1);
    if (close < 0) return null;
    const comma = text.indexOf(",", close);
    const end = comma < 0 ? text.length : comma;
    const isNext = text
      .slice(close + 1, end)
      .split(";")
      .some((param) => param.trim() === 'rel="next"');
    if (isNext && close > open + 1) return text.slice(open + 1, close);
    if (comma < 0) return null;
    at = comma + 1;
  }
}

/** The real GitHub, for the fork kartikangiras/typeorm only. */
export class GitHubRest implements GitHubPort {
  private readonly token: string;
  private readonly api: string;
  private readonly sonar: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly listEveryMs: number;
  private readonly maxAttempts: number;
  private readonly maxWaitMs: number;
  private readonly dispatchCheckMs: number;
  private readonly branchPrefix: string;
  private readonly repoPath = `/repos/${OWNER}/${REPO}`;
  private runs = new Map<number, RunInfo>();
  private listedAt: number | null = null;
  private listing: Promise<void> | null = null;

  constructor(options: RestOptions = {}) {
    if ((options.owner ?? OWNER).toLowerCase() !== OWNER || (options.repo ?? REPO).toLowerCase() !== REPO) {
      throw new Error(`Pit Crew may only use ${OWNER}/${REPO}, not ${options.owner ?? OWNER}/${options.repo ?? REPO}`);
    }
    const token = options.token ?? process.env.GITHUB_TOKEN;
    if (!token) throw new Error("GITHUB_TOKEN is not set");
    this.token = token;
    this.api = checkBase("apiBase", options.apiBase ?? GITHUB_API, GITHUB_API);
    this.sonar = checkBase("sonarBase", options.sonarBase ?? SONARCLOUD, SONARCLOUD);
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.listEveryMs = options.listEveryMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.maxWaitMs = options.maxWaitMs ?? 120_000;
    this.dispatchCheckMs = options.dispatchCheckMs ?? 15_000;
    this.branchPrefix = options.branchPrefix ?? "pit-crew";
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.token, Buffer.from(`x-access-token:${this.token}`).toString("base64")]);
  }

  // ---- requests ----

  /** How long GitHub asks us to wait after a 403 or 429, or null when the answer has no such request. */
  private limitDelay(res: Response): number | null {
    const retryAfter = res.headers.get("retry-after");
    if (retryAfter !== null) {
      const seconds = Number(retryAfter);
      const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - this.now();
      if (Number.isFinite(wait)) return Math.max(0, wait);
    }
    if (res.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - this.now());
    }
    return null;
  }

  /**
   * One request, with retries: 5xx and network errors back off (1 s, 2 s, 4 s, …); 403 and 429 wait as long as
   * Retry-After or x-ratelimit-reset says. Attempts and the total wait are capped. Returns any other response as it is.
   * With `safeToRepeat` false, a 5xx or a network error is not retried but thrown as an UncertainRequestError: GitHub may
   * have done the work already. A rate limit is still waited out, because the request was refused.
   */
  private async send(method: string, target: string, body?: unknown, auth = true, safeToRepeat = true): Promise<Response> {
    const url = target.startsWith("http") ? target : `${this.api}${target}`;
    const shown = this.redact(new URL(url).pathname);
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      let problem = "";
      let delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      try {
        res = await this.fetchFn(url, {
          method,
          headers: {
            accept: "application/vnd.github+json",
            "user-agent": "pit-crew",
            "x-github-api-version": "2022-11-28",
            ...(auth ? { authorization: `Bearer ${this.token}` } : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        const cause = (error as { cause?: { code?: string } }).cause?.code;
        problem = this.redact(`${(error as Error).message}${cause ? ` (${cause})` : ""}`);
      }
      if (res) {
        const limited = res.status === 429 || res.status === 403 ? this.limitDelay(res) : null;
        if (limited !== null) {
          delay = limited;
          problem = `rate limited (status ${res.status})`;
        } else if (res.status === 429 || res.status >= 500) {
          problem = `status ${res.status}`;
        } else {
          return res;
        }
        await res.arrayBuffer().catch(() => undefined); // free the connection
      }
      if (!safeToRepeat && (res === undefined || res.status >= 500)) throw new UncertainRequestError(`${method} ${shown} got no usable answer: ${problem}`);
      if (attempt >= this.maxAttempts || waited + delay > this.maxWaitMs) {
        throw new Error(`${method} ${shown} failed after ${attempt} attempt(s): ${problem}${res && res.status < 500 ? `; asked to wait ${Math.ceil(delay / 1000)}s` : ""}`);
      }
      waited += delay;
      await this.sleep(delay);
    }
  }

  private async fail(method: string, res: Response, target: string): Promise<never> {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    const path = new URL(target, this.api).pathname;
    const hint = res.status === 403 && /Resource not accessible by (personal access )?token/i.test(text) ? `\nThis is the token's settings: it lacks ${permissionFor(method, path)}.` : "";
    throw new HttpError(res.status, this.redact(`${method} ${path} answered ${res.status}: ${text}${hint}`));
  }

  private async json<T>(method: string, target: string, body?: unknown): Promise<T> {
    const res = await this.send(method, target, body);
    if (!res.ok) return this.fail(method, res, target);
    return (await res.json()) as T;
  }

  /** null for a 404. */
  private async jsonOrNull<T>(target: string): Promise<T | null> {
    const res = await this.send("GET", target);
    if (res.status === 404) return null;
    if (!res.ok) return this.fail("GET", res, target);
    return (await res.json()) as T;
  }

  /** Every item of a paginated list, following the Link header, which must stay on the same server. */
  private async pages<T>(target: string, key: string): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = target;
    for (let page = 0; url !== null && page < MAX_PAGES; page++) {
      const res: Response = await this.send("GET", url);
      if (!res.ok) return this.fail("GET", res, url);
      const body = (await res.json()) as unknown;
      out.push(...((Array.isArray(body) ? (body as T[]) : (body as Record<string, T[]>)[key]) ?? [])); // a bare array has no key
      url = nextLink(res.headers.get("link"));
      if (url !== null && new URL(url).origin !== this.api) throw new Error(`a next page on another server: ${this.redact(new URL(url).origin)}`);
    }
    return out;
  }

  // ---- runs ----

  private toRun(raw: RawRun): RunInfo {
    const title = String(raw.display_title ?? "");
    const completed = raw.status === "completed";
    const conclusion = completed ? (["success", "failure", "cancelled", "timed_out"].includes(raw.conclusion ?? "") ? (raw.conclusion as RunInfo["conclusion"]) : "failure") : null;
    return {
      id: raw.id,
      label: /^Tests - (.+)$/s.exec(title)?.[1] ?? title,
      url: raw.html_url,
      ref: raw.head_branch,
      status: completed ? "completed" : raw.status === "in_progress" ? "in_progress" : "queued",
      conclusion,
    };
  }

  /**
   * One list request every `listEveryMs`, shared by everyone who asks in between. Only the runs of tests.yml are listed:
   * every labelled run comes from it, and other workflows' runs must not push an experiment's runs out of the latest 100.
   * `fresh` skips the wait; only a failed dispatch asks for it.
   */
  private async refreshRuns(fresh = false): Promise<void> {
    if (this.listing) {
      await this.listing;
      if (!fresh) return;
    }
    if (!fresh && this.listedAt !== null && this.now() - this.listedAt < this.listEveryMs) return;
    this.listing = (async () => {
      try {
        const body = await this.json<{ workflow_runs: RawRun[] }>("GET", `${this.repoPath}/actions/workflows/tests.yml/runs?per_page=100`);
        for (const raw of body.workflow_runs) this.runs.set(raw.id, this.toRun(raw));
        this.listedAt = this.now();
      } finally {
        this.listing = null;
      }
    })();
    return this.listing;
  }

  private newestWithLabel(label: string): RunInfo | null {
    let found: RunInfo | null = null;
    for (const info of this.runs.values()) if (info.label === label && (found === null || info.id > found.id)) found = info;
    return found;
  }

  async findRunByLabel(label: string, options: { fresh?: boolean } = {}): Promise<RunInfo | null> {
    await this.refreshRuns(options.fresh === true);
    return this.newestWithLabel(label);
  }

  async getRun(id: number): Promise<RunInfo> {
    await this.refreshRuns();
    const known = this.runs.get(id);
    if (known) return known;
    const raw = await this.jsonOrNull<RawRun>(`${this.repoPath}/actions/runs/${id}`); // older than the latest 100
    if (raw === null) throw new Error(`run ${id} not found`);
    const info = this.toRun(raw);
    this.runs.set(id, info);
    return info;
  }

  /**
   * Starts a run. A 5xx or a reset may come after GitHub created the run, and two runs with one label would compete for
   * machines and skew the timing, so a dispatch is never repeated blindly: after one that failed this way we wait
   * `dispatchCheckMs` (15 s), read a fresh list, and dispatch again only if no run has the label (up to 3 dispatches).
   * Another failure, such as a 422, is final at once.
   *
   * The Timekeeper adds to this on a restart: it writes `dispatch:<label>` before it calls us, so a process that is killed
   * and started again looks for the label first and dispatches again only when the intent is older than `visibleWithinMs`
   * (6 minutes in the real config) and still no run has the label. Two checks, one rule: look for the label before you dispatch.
   */
  async dispatch(request: { ref: string; only: string; label: string }): Promise<void> {
    const path = `${this.repoPath}/actions/workflows/tests.yml/dispatches`;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await this.send("POST", path, { ref: request.ref, inputs: { only: request.only, label: request.label } }, true, false);
        if (res.status === 422) {
          const said = (await res.clone().text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
          if (/Actions has been disabled/i.test(said)) throw new Error(this.redact(`GitHub Actions is disabled for ${OWNER}/${REPO} (GitHub's answer: ${said}); no run can start until it is enabled again.`)); // final: not retried
        }
        if (!res.ok) await this.fail("POST", res, path);
        await res.arrayBuffer().catch(() => undefined);
        return;
      } catch (error) {
        if (!(error instanceof UncertainRequestError)) throw error;
        if (attempt >= MAX_DISPATCHES) throw new Error(`${error.message}; dispatched ${attempt} times and no run has the label ${request.label}`);
        await this.sleep(this.dispatchCheckMs);
        await this.refreshRuns(true);
        if (this.newestWithLabel(request.label) !== null) return; // it did start
      }
    }
  }

  async listJobs(runId: number): Promise<JobInfo[]> {
    const jobs = await this.pages<RawJob>(`${this.repoPath}/actions/runs/${runId}/jobs?per_page=100&filter=latest`, "jobs");
    return jobs.map(toJobInfo);
  }

  private async liveArtifacts(runId: number): Promise<RawArtifact[]> {
    const all = await this.pages<RawArtifact>(`${this.repoPath}/actions/runs/${runId}/artifacts?per_page=100`, "artifacts");
    return all.filter((artifact) => artifact.expired !== true);
  }

  async listArtifacts(runId: number): Promise<string[]> {
    return (await this.liveArtifacts(runId)).map((artifact) => artifact.name);
  }

  /** Text of the single file in the artifact's zip, read with `unzip -p` (fixed arguments), or null when it is missing or expired. */
  async downloadArtifact(runId: number, artifact: string): Promise<string | null> {
    const found = (await this.liveArtifacts(runId)).find((a) => a.name === artifact);
    if (!found) return null;
    const target = `${this.repoPath}/actions/artifacts/${found.id}/zip`;
    const res = await this.send("GET", target); // redirects to storage; fetch leaves the token behind on another origin
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) return this.fail("GET", res, target);
    const dir = await mkdtemp(join(tmpdir(), "pitcrew-artifact-"));
    try {
      const zip = join(dir, "artifact.zip");
      await writeFile(zip, Buffer.from(await res.arrayBuffer()));
      const names = (await run("unzip", ["-Z1", zip], { maxBuffer: 1024 * 1024 })).stdout.split("\n").filter((line) => line !== "");
      if (names.length !== 1) throw new Error(`artifact ${artifact} has ${names.length} files, expected one`);
      const { stdout } = await run("unzip", ["-p", zip], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
      return stdout;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // ---- pull requests ----

  private toPull(raw: RawPull): PullRequest {
    return { number: raw.number, url: raw.html_url, head: raw.head.ref, base: raw.base.ref, merged: raw.merged ?? raw.merged_at != null };
  }

  /** Open or closed, from kartikangiras:<head>; an open one first, else the newest. */
  async findPullRequest(head: string): Promise<PullRequest | null> {
    const list = await this.json<RawPull[]>("GET", `${this.repoPath}/pulls?state=all&head=${encodeURIComponent(`${OWNER}:${head}`)}&per_page=100`);
    const mine = list.filter((pr) => pr.head.ref === head);
    const pick = mine.find((pr) => pr.state === "open") ?? mine.sort((a, b) => b.number - a.number)[0];
    return pick ? this.toPull(pick) : null;
  }

  async createPullRequest(request: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    if (request.base !== BASE_BRANCH) throw new Error(`pull requests go to ${BASE_BRANCH} only, not ${request.base}`);
    return this.toPull(await this.json<RawPull>("POST", `${this.repoPath}/pulls`, { title: request.title, body: request.body, head: request.head, base: request.base }));
  }

  async mergePullRequest(prNumber: number): Promise<void> {
    const pr = await this.json<RawPull>("GET", `${this.repoPath}/pulls/${prNumber}`);
    if (pr.base.ref !== BASE_BRANCH) throw new Error(`pull request ${prNumber} is for ${pr.base.ref}; only ${BASE_BRANCH} may be merged`);
    if (this.toPull(pr).merged) return;
    await this.json("PUT", `${this.repoPath}/pulls/${prNumber}/merge`, { merge_method: "merge" });
  }

  /** Only the crew's own pull requests: the head branch starts with the branch prefix. */
  private async crewPull(prNumber: number): Promise<RawPull> {
    const pr = await this.json<RawPull>("GET", `${this.repoPath}/pulls/${prNumber}`);
    if (!pr.head.ref.startsWith(`${this.branchPrefix}/`)) throw new Error(`pull request ${prNumber} is not one of the crew's: its branch does not start with ${this.branchPrefix}/`);
    return pr;
  }

  async listComments(prNumber: number): Promise<string[]> {
    await this.crewPull(prNumber);
    return this.commentBodies(prNumber);
  }

  private async commentBodies(prNumber: number): Promise<string[]> {
    const comments = await this.pages<{ body?: string }>(`${this.repoPath}/issues/${prNumber}/comments?per_page=100`, "");
    return comments.map((comment) => comment.body ?? "");
  }

  /**
   * One comment, redacted of secrets. A 5xx or a reset may come after GitHub stored it, so it is not repeated blindly:
   * the comments are read again, and the post counts as done when this text is among them. A rate limit is waited out.
   */
  async postComment(prNumber: number, body: string): Promise<void> {
    await this.crewPull(prNumber);
    const text = this.redact(body);
    const path = `${this.repoPath}/issues/${prNumber}/comments`;
    try {
      const res = await this.send("POST", path, { body: text }, true, false);
      if (!res.ok) await this.fail("POST", res, path);
      await res.arrayBuffer().catch(() => undefined);
    } catch (error) {
      if (!(error instanceof UncertainRequestError)) throw error;
      const same = (b: string) => b.replace(/\r\n/g, "\n").trim() === text.trim();
      if ((await this.commentBodies(prNumber)).some(same)) return;
      throw error;
    }
  }

  /** PATCH state closed, after looking that the pull request is still open; the branch is kept. */
  async closePullRequest(prNumber: number): Promise<void> {
    const pr = await this.crewPull(prNumber);
    if (pr.state !== "open") return;
    await this.json("PATCH", `${this.repoPath}/pulls/${prNumber}`, { state: "closed" });
  }

  /** Pending until the pull request's latest commit has the gate's check run; a check on an older commit says nothing. */
  async getGate(prNumber: number): Promise<GateResult> {
    const pr = await this.json<RawPull>("GET", `${this.repoPath}/pulls/${prNumber}`);
    const checks = await this.pages<RawCheck>(`${this.repoPath}/commits/${pr.head.sha}/check-runs?per_page=100&check_name=${GATE_CHECK}`, "check_runs");
    const gate = checks.filter((check) => check.name === GATE_CHECK).sort((a, b) => b.id - a.id)[0];
    if (!gate || gate.status !== "completed") return { state: "pending", findings: [], ...(await this.notStarted(pr)) };
    if (gate.conclusion === "success") return { state: "success", findings: [] };
    return { state: "failure", findings: await this.findings(prNumber) };
  }

  /**
   * Pending cannot tell slow from never. A pull request older than 10 minutes whose head commit has no check suite from
   * GitHub Actions at all has not started its gate: say so (a `notice`; the state and the timeout stay as they are).
   */
  private async notStarted(pr: RawPull): Promise<{ notice?: string }> {
    const created = pr.created_at ? Date.parse(pr.created_at) : Number.NaN;
    if (!(this.now() - created > 10 * 60_000)) return {};
    const suites = await this.pages<RawSuite>(`${this.repoPath}/commits/${pr.head.sha}/check-suites?per_page=100`, "check_suites");
    if (suites.some((suite) => suite.app?.slug === "github-actions")) return {};
    return { notice: `the gate has not started: pull request #${pr.number} is older than 10 minutes and its head commit has no GitHub Actions check suite; GitHub Actions may be disabled for ${OWNER}/${REPO}` };
  }

  /** SonarQube's open issues for the pull request. If SonarCloud can't be reached the gate still fails, and a finding says so. */
  private async findings(prNumber: number): Promise<string[]> {
    const query = `componentKeys=${SONAR_PROJECT}&pullRequest=${prNumber}&resolved=false&organization=${SONAR_ORGANIZATION}&ps=500`;
    try {
      const res = await this.send("GET", `${this.sonar}/api/issues/search?${query}`, undefined, false);
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = (await res.json()) as { issues?: RawIssue[] };
      const issues = body.issues ?? [];
      if (issues.length === 0) return ["the quality gate failed, but SonarQube lists no open issue for the pull request (check coverage and duplication)"];
      return issues.map((issue) => `${issue.severity} ${issue.rule}: ${issue.message} (${String(issue.component).replace(`${SONAR_PROJECT}:`, "")}${issue.line ? `:${issue.line}` : ""})`);
    } catch (error) {
      return [`the quality gate failed, and SonarQube's issues could not be fetched: ${this.redact((error as Error).message)}`];
    }
  }
}
