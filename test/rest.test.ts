import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32 } from "node:zlib";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { GitHubRest, nextLink, permissionFor, type RestOptions } from "../src/github/rest.ts";

const TOKEN = "ghp_SECRETtoken0123456789abcdef";
const TOKEN_B64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const R = "/repos/kartikangiras/typeorm";
/** Only the runs of tests.yml are listed. */
const LIST = `${R}/actions/workflows/tests.yml/runs`;

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: string;
}
interface Reply {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string | Buffer;
  destroy?: boolean;
}
type Route = Reply | ((seen: Seen, call: number) => Reply);

let server: Server;
let base = "";
let routes = new Map<string, Route>();
let seen: Seen[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const entry: Seen = { method: req.method ?? "", path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      const key = `${entry.method} ${entry.path}`;
      const route = routes.get(key);
      const call = seen.filter((s) => s.method === entry.method && s.path === entry.path).length;
      const reply: Reply = route === undefined ? { status: 500, body: `no route for ${key}` } : typeof route === "function" ? route(entry, call) : route;
      if (reply.destroy) {
        req.socket.destroy();
        return;
      }
      res.writeHead(reply.status ?? 200, { ...(reply.json === undefined ? {} : { "content-type": "application/json" }), ...reply.headers });
      res.end(reply.json === undefined ? (reply.body ?? "") : JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let now = 1_700_000_000_000;
let sleeps: number[] = [];
const clock = {
  now: () => now,
  sleep: async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  },
};
afterEach(() => {
  routes = new Map();
  seen = [];
  sleeps = [];
  now = 1_700_000_000_000;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const client = (extra: Partial<RestOptions> = {}) => new GitHubRest({ token: TOKEN, apiBase: base, sonarBase: base, ...clock, ...extra });
const on = (key: string, route: Route) => routes.set(key, route);
const count = (key: string) => seen.filter((s) => `${s.method} ${s.path}` === key).length;
const next = (path: string) => ({ link: `<${base}${path}>; rel="next"` });

const rawRun = (id: number, label: string, status = "completed", conclusion: string | null = "success") => ({
  id,
  display_title: `Tests - ${label}`,
  html_url: `https://github.com/kartikangiras/typeorm/actions/runs/${id}`,
  head_branch: "split-oracle",
  status,
  conclusion,
});
const rawPull = (number: number, extra: object = {}) => ({
  number,
  html_url: `https://github.com/kartikangiras/typeorm/pull/${number}`,
  state: "open",
  merged_at: null,
  head: { ref: "split-oracle", sha: `sha-${number}` },
  base: { ref: "master" },
  ...extra,
});

/** A zip of stored (uncompressed) files, built by hand so the tests need no zip tool. */
function zip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const n = Buffer.from(name);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    local.push(lh, n, data);
    central.push(ch, n);
    offset += lh.length + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

describe("construction", () => {
  it("refuses any repository but kartikangiras/typeorm", () => {
    expect(() => client({ owner: "typeorm" })).toThrow(/kartikangiras\/typeorm, not typeorm\/typeorm/);
    expect(() => client({ repo: "pit-crew" })).toThrow(/not kartikangiras\/pit-crew/);
    expect(() => client({ owner: "KartikAngiras", repo: "TypeORM" })).not.toThrow();
  });
  it("needs a token, from the option or GITHUB_TOKEN, and says only that it is missing", () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    expect(() => new GitHubRest({ apiBase: base })).toThrow("GITHUB_TOKEN is not set");
    vi.stubEnv("GITHUB_TOKEN", TOKEN);
    expect(() => new GitHubRest({ apiBase: base })).not.toThrow();
  });
  it("sends the token only to api.github.com or a loopback address", () => {
    expect(() => client({ apiBase: "https://evil.example" })).toThrow(/apiBase must be https:\/\/api.github.com or a loopback address/);
    expect(() => client({ apiBase: "http://api.github.com" })).toThrow(/apiBase/);
    expect(() => client({ sonarBase: "https://sonar.evil.example" })).toThrow(/sonarBase/);
    expect(() => client({ apiBase: "https://api.github.com", sonarBase: "https://sonarcloud.io" })).not.toThrow();
    expect(() => client({ apiBase: "http://localhost:1234" })).not.toThrow();
  });
  it("uses the real fetch, clock and sleep when none are given", async () => {
    on(`GET ${R}/actions/runs/5`, { json: rawRun(5, "x") });
    on(`GET ${LIST}`, { json: { workflow_runs: [] } });
    const real = new GitHubRest({ token: TOKEN, apiBase: base });
    expect((await real.getRun(5)).id).toBe(5);
  });
});

describe("runs", () => {
  it("serves findRunByLabel and getRun from one list request every 30 seconds", async () => {
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(11, "exp-001/old-1", "in_progress", null), rawRun(12, "exp-001/new-1")] } });
    const gh = client();
    expect(await gh.findRunByLabel("exp-001/old-1")).toEqual({
      id: 11,
      label: "exp-001/old-1",
      url: "https://github.com/kartikangiras/typeorm/actions/runs/11",
      ref: "split-oracle",
      status: "in_progress",
      conclusion: null,
    });
    expect((await gh.getRun(12)).conclusion).toBe("success");
    expect(await gh.findRunByLabel("nope")).toBeNull();
    expect(count(`GET ${LIST}`)).toBe(1);
    expect(seen[0]!.query.get("per_page")).toBe("100");
    now += 29_000;
    await gh.getRun(11);
    expect(count(`GET ${LIST}`)).toBe(1);
    now += 1_000;
    await gh.getRun(11);
    expect(count(`GET ${LIST}`)).toBe(2);
  });
  it("shares one request between callers that ask at the same time", async () => {
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(1, "a"), rawRun(2, "b"), rawRun(3, "c")] } });
    const gh = client();
    const found = await Promise.all([gh.findRunByLabel("a"), gh.findRunByLabel("b"), gh.getRun(3)]);
    expect(found.map((r) => r?.id)).toEqual([1, 2, 3]);
    expect(count(`GET ${LIST}`)).toBe(1);
  });
  it("takes the newest run when a label was run twice, and maps unusual states", async () => {
    on(`GET ${LIST}`, {
      json: {
        workflow_runs: [
          rawRun(20, "same", "completed", "failure"),
          rawRun(21, "same", "waiting", null),
          rawRun(22, "other", "completed", "skipped"),
          rawRun(23, "queued", "queued", null),
          { ...rawRun(24, "x"), display_title: "Something else" },
        ],
      },
    });
    const gh = client();
    expect((await gh.findRunByLabel("same"))?.id).toBe(21);
    expect((await gh.getRun(21)).status).toBe("queued");
    expect((await gh.getRun(22)).conclusion).toBe("failure"); // skipped is no pass
    expect((await gh.getRun(23)).status).toBe("queued");
    expect((await gh.getRun(24)).label).toBe("Something else");
  });
  it("fetches a run that is not in the latest list, and fails for one that does not exist", async () => {
    on(`GET ${LIST}`, { json: { workflow_runs: [] } });
    on(`GET ${R}/actions/runs/99`, { json: rawRun(99, "old") });
    on(`GET ${R}/actions/runs/98`, { status: 404, json: { message: "Not Found" } });
    const gh = client();
    expect((await gh.getRun(99)).label).toBe("old");
    await gh.getRun(99);
    expect(count(`GET ${R}/actions/runs/99`)).toBe(1); // remembered
    await expect(gh.getRun(98)).rejects.toThrow("run 98 not found");
  });
  it("starts a run with the ref and the inputs, and reports a refusal", async () => {
    on(`POST ${R}/actions/workflows/tests.yml/dispatches`, { status: 204 });
    await client().dispatch({ ref: "split-oracle", only: "oracle-22", label: "exp-001/new-1" });
    expect(JSON.parse(seen[0]!.body)).toEqual({ ref: "split-oracle", inputs: { only: "oracle-22", label: "exp-001/new-1" } });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    on(`POST ${R}/actions/workflows/tests.yml/dispatches`, { status: 422, json: { message: "No ref found" } });
    await expect(client().dispatch({ ref: "nope", only: "a", label: "b" })).rejects.toThrow(/answered 422: .*No ref found/);
  });
});

describe("the run list and a dispatch that may have worked", () => {
  const post = `POST ${R}/actions/workflows/tests.yml/dispatches`;
  const request = { ref: "split-oracle", only: "oracle-22", label: "exp-001/new-1" };

  it("lists the runs of tests.yml and no other workflow", async () => {
    on(`GET ${LIST}`, { json: { workflow_runs: [] } });
    await client().findRunByLabel("x");
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${R}/actions/workflows/tests.yml/runs`]);
    expect(seen[0]!.query.get("per_page")).toBe("100");
  });
  it("reads the list again when asked for a fresh one, and not otherwise, within the 30 seconds", async () => {
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(1, "a")] } });
    const gh = client();
    await gh.findRunByLabel("a");
    now += 5_000;
    await gh.findRunByLabel("a");
    expect(count(`GET ${LIST}`)).toBe(1);
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(1, "a"), rawRun(2, "b")] } });
    expect(await gh.findRunByLabel("b")).toBeNull(); // the cached list does not have it yet
    expect((await gh.findRunByLabel("b", { fresh: true }))?.id).toBe(2);
    expect(count(`GET ${LIST}`)).toBe(2);
  });
  it("does not dispatch again after a 5xx when the run exists: it waits 15 seconds and reads a fresh list", async () => {
    on(post, { status: 502, body: "bad gateway" });
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(31, "exp-001/new-1")] } });
    const gh = client();
    await gh.findRunByLabel("other"); // a list read a moment ago does not count: the check reads again
    now += 1000;
    await gh.dispatch(request);
    expect(count(post)).toBe(1);
    expect(count(`GET ${LIST}`)).toBe(2);
    expect(sleeps).toEqual([15_000]);
    expect((await gh.findRunByLabel("exp-001/new-1"))?.id).toBe(31);
  });
  it("does not retry a 5xx in place, and dispatches again after a reset only when no run has the label", async () => {
    on(post, (_s, call) => (call === 1 ? { destroy: true } : { status: 204 }));
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(1, "another label")] } });
    await client().dispatch(request);
    expect(count(post)).toBe(2);
    expect(sleeps).toEqual([15_000]);
    expect(JSON.parse(seen.filter((s) => s.method === "POST")[1]!.body).inputs.label).toBe("exp-001/new-1");
  });
  it("gives up after three dispatches that all failed without an answer and none has a run", async () => {
    on(post, { status: 503 });
    on(`GET ${LIST}`, { json: { workflow_runs: [] } });
    await expect(client().dispatch(request)).rejects.toThrow(/status 503; dispatched 3 times and no run has the label exp-001\/new-1/);
    expect(count(post)).toBe(3);
    expect(sleeps).toEqual([15_000, 15_000]);
  });
  it("does not look for a run after a refusal that is plain, such as a 422", async () => {
    on(post, { status: 422, json: { message: "Workflow does not have 'workflow_dispatch' trigger" } });
    await expect(client().dispatch(request)).rejects.toThrow(/answered 422/);
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
  it("still waits out a rate limit on a dispatch, because the request was refused", async () => {
    on(post, (_s, call) => (call === 1 ? { status: 429, headers: { "retry-after": "4" } } : { status: 204 }));
    await client().dispatch(request);
    expect(count(post)).toBe(2);
    expect(sleeps).toEqual([4000]);
  });
  it("shares a fresh list with a read that is already running", async () => {
    on(post, { status: 500 });
    on(`GET ${LIST}`, { json: { workflow_runs: [rawRun(8, "exp-001/new-1")] }, headers: {} });
    const gh = client();
    const [, dispatched] = await Promise.all([gh.findRunByLabel("nothing"), gh.dispatch(request)]);
    expect(dispatched).toBeUndefined();
    expect(count(post)).toBe(1);
  });
});

describe("jobs and artifacts", () => {
  const job = (n: number, extra: object = {}) => ({ name: `job ${n}`, created_at: "c", started_at: "s", completed_at: "e", conclusion: "success", steps: [], ...extra });
  it("lists the latest jobs of a run across pages, with the first failed step", async () => {
    on(`GET ${R}/actions/runs/7/jobs`, (s) => {
      const page = Number(s.query.get("page") ?? 1);
      const jobs = Array.from({ length: page === 3 ? 10 : 15 }, (_, i) => job(page * 100 + i));
      if (page === 1) jobs[0] = job(0, { conclusion: "failure", steps: [{ name: "Set up", conclusion: "success" }, { name: "pnpm run test:ci", conclusion: "failure" }, { name: "Post", conclusion: "failure" }] });
      if (page === 1) jobs[1] = job(1, { started_at: null, completed_at: null, conclusion: null, steps: undefined });
      return { json: { total_count: 40, jobs }, headers: page < 3 ? next(`${R}/actions/runs/7/jobs?per_page=100&filter=latest&page=${page + 1}`) : {} };
    });
    const jobs = await client().listJobs(7);
    expect(jobs).toHaveLength(40);
    expect(seen.map((s) => s.query.get("filter"))).toEqual(["latest", "latest", "latest"]);
    expect(seen[0]!.query.get("per_page")).toBe("100");
    expect(jobs[0]).toEqual({ name: "job 0", createdAt: "c", startedAt: "s", completedAt: "e", conclusion: "failure", failedStep: "pnpm run test:ci" });
    expect(jobs[1]).toEqual({ name: "job 1", createdAt: "c", startedAt: null, completedAt: null, conclusion: null, failedStep: null });
    expect(jobs[2]!.failedStep).toBeNull();
  });
  it("does not follow a next page on another server, so the token stays here", async () => {
    on(`GET ${R}/actions/runs/7/jobs`, { json: { jobs: [job(1)] }, headers: { link: '<https://evil.example/steal?page=2>; rel="next"' } });
    await expect(client().listJobs(7)).rejects.toThrow(/next page on another server: https:\/\/evil.example/);
    expect(seen).toHaveLength(1);
  });
  it("lists artifacts across pages without the expired ones", async () => {
    on(`GET ${R}/actions/runs/7/artifacts`, (s) =>
      s.query.get("page") === "2"
        ? { json: { artifacts: [{ id: 3, name: "coverage-oracle-node-22-linux", expired: false }] } }
        : { json: { artifacts: [{ id: 1, name: "evidence-a", expired: false }, { id: 2, name: "evidence-old", expired: true }] }, headers: next(`${R}/actions/runs/7/artifacts?per_page=100&page=2`) },
    );
    expect(await client().listArtifacts(7)).toEqual(["evidence-a", "coverage-oracle-node-22-linux"]);
  });
  it("downloads the text of the single file in an artifact, without the token on the redirect to storage", async () => {
    const text = JSON.stringify({ cpu: "AMD", passed: [{ file: "f", name: "n é" }] });
    on(`GET ${R}/actions/runs/7/artifacts`, { json: { artifacts: [{ id: 41, name: "evidence-oracle-node-22-linux" }] } });
    on(`GET ${R}/actions/artifacts/41/zip`, { status: 302, headers: { location: `${base.replace("127.0.0.1", "localhost")}/blob/41` } });
    on("GET /blob/41", { body: zip({ "test-evidence.json": text }) });
    expect(await client().downloadArtifact(7, "evidence-oracle-node-22-linux")).toBe(text);
    expect(seen.at(-1)!.path).toBe("/blob/41");
    expect(seen.at(-1)!.headers.authorization).toBeUndefined();
    expect(seen.find((s) => s.path.endsWith("/zip"))!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });
  it("returns null for an artifact that is missing, expired or gone", async () => {
    on(`GET ${R}/actions/runs/7/artifacts`, { json: { artifacts: [{ id: 1, name: "old", expired: true }, { id: 2, name: "gone" }, { id: 3, name: "also-gone" }] } });
    on(`GET ${R}/actions/artifacts/2/zip`, { status: 410, json: { message: "expired" } });
    on(`GET ${R}/actions/artifacts/3/zip`, { status: 404 });
    const gh = client();
    expect(await gh.downloadArtifact(7, "missing")).toBeNull();
    expect(await gh.downloadArtifact(7, "old")).toBeNull();
    expect(await gh.downloadArtifact(7, "gone")).toBeNull();
    expect(await gh.downloadArtifact(7, "also-gone")).toBeNull();
    expect(count(`GET ${R}/actions/artifacts/1/zip`)).toBe(0);
  });
  it("refuses an artifact with more than one file, and reports a failed download", async () => {
    on(`GET ${R}/actions/runs/7/artifacts`, { json: { artifacts: [{ id: 5, name: "two" }, { id: 6, name: "bad" }] } });
    on(`GET ${R}/actions/artifacts/5/zip`, { body: zip({ "a.json": "1", "b.json": "2" }) });
    on(`GET ${R}/actions/artifacts/6/zip`, { status: 403, body: "nope" });
    const gh = client();
    await expect(gh.downloadArtifact(7, "two")).rejects.toThrow("artifact two has 2 files, expected one");
    await expect(gh.downloadArtifact(7, "bad")).rejects.toThrow(/answered 403: nope/);
  });
});

describe("pull requests", () => {
  it("finds a pull request from kartikangiras:<head>, open or closed", async () => {
    on(`GET ${R}/pulls`, { json: [rawPull(4, { state: "closed", merged_at: "t" }), rawPull(5, { state: "open" }), rawPull(3, { head: { ref: "other", sha: "x" } })] });
    const gh = client();
    expect(await gh.findPullRequest("split-oracle")).toEqual({ number: 5, url: "https://github.com/kartikangiras/typeorm/pull/5", head: "split-oracle", base: "master", merged: false });
    expect(seen[0]!.query.get("state")).toBe("all");
    expect(seen[0]!.query.get("head")).toBe("kartikangiras:split-oracle");
    on(`GET ${R}/pulls`, { json: [rawPull(4, { state: "closed", merged_at: "t" }), rawPull(2, { state: "closed" })] });
    expect(await gh.findPullRequest("split-oracle")).toMatchObject({ number: 4, merged: true });
    on(`GET ${R}/pulls`, { json: [] });
    expect(await gh.findPullRequest("split-oracle")).toBeNull();
  });
  it("opens a pull request to master only", async () => {
    on(`POST ${R}/pulls`, { status: 201, json: rawPull(8) });
    const gh = client();
    await expect(gh.createPullRequest({ head: "split-oracle", base: "main", title: "t", body: "b" })).rejects.toThrow("pull requests go to master only, not main");
    expect(seen).toHaveLength(0);
    expect(await gh.createPullRequest({ head: "split-oracle", base: "master", title: "Split Oracle", body: "why" })).toMatchObject({ number: 8, base: "master" });
    expect(JSON.parse(seen[0]!.body)).toEqual({ title: "Split Oracle", body: "why", head: "split-oracle", base: "master" });
  });
  it("merges with a merge commit, only into master, and only once", async () => {
    on(`GET ${R}/pulls/9`, { json: rawPull(9) });
    on(`PUT ${R}/pulls/9/merge`, { json: { merged: true } });
    on(`GET ${R}/pulls/10`, { json: rawPull(10, { base: { ref: "main" } }) });
    on(`GET ${R}/pulls/11`, { json: rawPull(11, { merged: true }) });
    const gh = client();
    await gh.mergePullRequest(9);
    expect(JSON.parse(seen.find((s) => s.method === "PUT")!.body)).toEqual({ merge_method: "merge" });
    await expect(gh.mergePullRequest(10)).rejects.toThrow("pull request 10 is for main; only master may be merged");
    await gh.mergePullRequest(11);
    expect(count(`PUT ${R}/pulls/10/merge`) + count(`PUT ${R}/pulls/11/merge`)).toBe(0);
  });
});

describe("Actions disabled on the fork", () => {
  const post = `POST ${R}/actions/workflows/tests.yml/dispatches`;
  const disabled = { status: 422, json: { message: "Actions has been disabled for this repository." } };
  it("says so on a dispatch, and does not retry or look for a run", async () => {
    on(post, disabled);
    const error = (await client().dispatch({ ref: "r", only: "o", label: "l" }).catch((e: Error) => e)) as Error;
    expect(error.message).toBe("GitHub Actions is disabled for kartikangiras/typeorm (GitHub's answer: {\"message\":\"Actions has been disabled for this repository.\"}); no run can start until it is enabled again.");
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(error.message).not.toContain(TOKEN);
  });
  it("keeps a plain 422 as the old error", async () => {
    on(post, { status: 422, json: { message: "No ref found for: x" } });
    await expect(client().dispatch({ ref: "x", only: "o", label: "l" })).rejects.toThrow(/answered 422: .*No ref found/);
  });
});

describe("a gate that never started", () => {
  const pull = (age: number) => rawPull(5, { created_at: new Date(now - age).toISOString() });
  const suites = `GET ${R}/commits/sha-5/check-suites`;
  const setup = (age: number, checkSuites: object[]) => {
    on(`GET ${R}/pulls/5`, { json: pull(age) });
    on(`GET ${R}/commits/sha-5/check-runs`, { json: { check_runs: [] } });
    on(suites, { json: { total_count: checkSuites.length, check_suites: checkSuites } });
  };
  it("adds a notice for an old pull request whose head has no GitHub Actions suite, but stays pending", async () => {
    setup(11 * 60_000, [{ app: { slug: "sonarqubecloud" } }, { app: null }]);
    const gate = await client().getGate(5);
    expect(gate.state).toBe("pending");
    expect(gate.findings).toEqual([]);
    expect(gate.notice).toMatch(/gate has not started.*#5.*older than 10 minutes.*GitHub Actions may be disabled for kartikangiras\/typeorm/);
  });
  it("has no notice when a GitHub Actions suite exists, when the pull request is young, or when the date is missing", async () => {
    setup(11 * 60_000, [{ app: { slug: "github-actions" } }]);
    expect((await client().getGate(5)).notice).toBeUndefined();
    seen = [];
    setup(9 * 60_000, []);
    expect((await client().getGate(5)).notice).toBeUndefined();
    expect(count(suites)).toBe(0); // not even asked
    on(`GET ${R}/pulls/5`, { json: rawPull(5) });
    expect((await client().getGate(5)).notice).toBeUndefined();
  });
});

describe("the gate", () => {
  const check = (id: number, extra: object = {}) => ({ id, name: "sonarqube", status: "completed", conclusion: "success", ...extra });
  const checks = (sha: string, runs: object[]) => on(`GET ${R}/commits/${sha}/check-runs`, { json: { total_count: runs.length, check_runs: runs } });
  const issue = { severity: "MAJOR", rule: "typescript:S6959", message: "Add an initial value", component: "kartikangiras_typeorm:src/a.ts", line: 31 };

  it("stays pending until the latest commit has the check, however the older commit ended", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5, { head: { ref: "b", sha: "new" } }) });
    checks("new", []);
    on(`GET ${R}/commits/old/check-runs`, { json: { check_runs: [check(1)] } });
    expect(await client().getGate(5)).toEqual({ state: "pending", findings: [] });
    expect(count(`GET ${R}/commits/old/check-runs`)).toBe(0);
    expect(seen.find((s) => s.path.endsWith("/check-runs"))!.query.get("check_name")).toBe("sonarqube");
    on(`GET ${R}/pulls/5`, { json: rawPull(5, { head: { ref: "b", sha: "old" } }) });
    expect(await client().getGate(5)).toEqual({ state: "success", findings: [] });
  });
  it("is pending while the check runs, and ignores checks of other names", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5) });
    checks("sha-5", [check(1, { status: "in_progress", conclusion: null }), check(2, { name: "lint", conclusion: "failure" })]);
    expect(await client().getGate(5)).toEqual({ state: "pending", findings: [] });
  });
  it("is success on the newest check run of the commit", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5) });
    checks("sha-5", [check(1, { conclusion: "failure" }), check(3), check(2, { conclusion: "failure" })]);
    expect(await client().getGate(5)).toEqual({ state: "success", findings: [] });
  });
  it("fails with SonarQube's findings, read without the GitHub token", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5) });
    checks("sha-5", [check(1, { conclusion: "failure" })]);
    on("GET /api/issues/search", { json: { issues: [issue, { ...issue, rule: "x:S1", message: "m", component: "kartikangiras_typeorm:b.ts", line: undefined }] } });
    const gate = await client().getGate(5);
    expect(gate).toEqual({ state: "failure", findings: ["MAJOR typescript:S6959: Add an initial value (src/a.ts:31)", "MAJOR x:S1: m (b.ts)"] });
    const sonar = seen.find((s) => s.path === "/api/issues/search")!;
    expect(Object.fromEntries(sonar.query)).toMatchObject({ componentKeys: "kartikangiras_typeorm", pullRequest: "5", resolved: "false", organization: "kartikangiras" });
    expect(sonar.headers.authorization).toBeUndefined();
  });
  it("fails for every other conclusion, and says so when SonarQube lists nothing", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5) });
    checks("sha-5", [check(1, { conclusion: "cancelled" })]);
    on("GET /api/issues/search", { json: { issues: [] } });
    expect(await client().getGate(5)).toMatchObject({ state: "failure", findings: [expect.stringMatching(/lists no open issue/)] });
    on("GET /api/issues/search", { json: {} });
    expect((await client().getGate(5)).findings[0]).toMatch(/lists no open issue/);
  });
  it("still fails when SonarQube can't be reached, with a finding that says so", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5) });
    checks("sha-5", [check(1, { conclusion: "failure" })]);
    on("GET /api/issues/search", { status: 503, body: "down" });
    const gate = await client().getGate(5);
    expect(gate.state).toBe("failure");
    expect(gate.findings).toEqual([expect.stringMatching(/could not be fetched: GET \/api\/issues\/search failed after 5 attempt\(s\): status 503/)]);
    on("GET /api/issues/search", { status: 400, body: "bad" });
    expect((await client().getGate(5)).findings[0]).toMatch(/could not be fetched: status 400/);
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const deadBase = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const dead = client({ sonarBase: deadBase });
    expect((await dead.getGate(5)).findings[0]).toMatch(/could not be fetched/);
  });
});

describe("retries and rate limits", () => {
  const ok = { json: { workflow_runs: [rawRun(1, "a")] } };
  const list = `GET ${LIST}`;

  it("retries a 5xx with a growing wait", async () => {
    on(list, (_s, call) => (call < 3 ? { status: 502, body: "bad gateway" } : ok));
    expect((await client().getRun(1)).id).toBe(1);
    expect(sleeps).toEqual([1000, 2000]);
  });
  it("retries a connection reset", async () => {
    on(list, (_s, call) => (call === 1 ? { destroy: true } : ok));
    expect((await client().getRun(1)).id).toBe(1);
    expect(sleeps).toEqual([1000]);
  });
  it("gives up after the attempts, saying what went wrong", async () => {
    on(list, { status: 500 });
    await expect(client().getRun(1)).rejects.toThrow(`GET ${LIST} failed after 5 attempt(s): status 500`);
    expect(sleeps).toEqual([1000, 2000, 4000, 8000]);
    expect(count(list)).toBe(5);
    sleeps = [];
    seen = [];
    await expect(client({ maxAttempts: 2 }).getRun(1)).rejects.toThrow("after 2 attempt(s)");
    expect(sleeps).toEqual([1000]);
  });
  it("waits as long as Retry-After says on a 429 or a 403", async () => {
    on(list, (_s, call) => (call === 1 ? { status: 429, headers: { "retry-after": "7" } } : call === 2 ? { status: 403, headers: { "retry-after": "3" } } : ok));
    await client().getRun(1);
    expect(sleeps).toEqual([7000, 3000]);
  });
  it("understands a Retry-After date", async () => {
    on(list, (_s, call) => (call === 1 ? { status: 429, headers: { "retry-after": new Date(now + 12_000).toUTCString() } } : ok));
    await client().getRun(1);
    expect(sleeps).toEqual([12_000]);
  });
  it("waits until x-ratelimit-reset when the limit is used up", async () => {
    on(list, (_s, call) => (call === 1 ? { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1000) + 20) } } : ok));
    await client().getRun(1);
    expect(sleeps[0]).toBeGreaterThan(19_000);
    expect(sleeps[0]).toBeLessThanOrEqual(20_000);
    sleeps = [];
    seen = [];
    on(list, (_s, call) => (call === 1 ? { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1000) - 5) } } : ok));
    await client().getRun(1);
    expect(sleeps).toEqual([0]);
  });
  it("backs off on a 429 with no hint, and does not retry a plain 403", async () => {
    on(list, (_s, call) => (call === 1 ? { status: 429 } : ok));
    await client().getRun(1);
    expect(sleeps).toEqual([1000]);
    seen = [];
    on(list, { status: 403, json: { message: "Resource not accessible by personal access token" } });
    await expect(client().getRun(1)).rejects.toThrow(/answered 403: .*not accessible/);
    expect(count(list)).toBe(1);
  });
  it("says which token permission a call needs when GitHub answers 403 Resource not accessible", async () => {
    const denied = { status: 403, json: { message: "Resource not accessible by personal access token" } };
    on(`POST ${R}/pulls`, denied);
    on(`POST ${R}/actions/workflows/tests.yml/dispatches`, denied);
    on(`GET ${R}/actions/runs/1/jobs`, denied);
    on(`GET ${R}/contents`, denied);
    const gh = client();
    await expect(gh.createPullRequest({ head: "h", base: "master", title: "t", body: "b" })).rejects.toThrow(/answered 403: .*\nThis is the token's settings: it lacks Pull requests: write\./);
    await expect(gh.dispatch({ ref: "r", only: "o", label: "l" })).rejects.toThrow("it lacks Actions: write.");
    await expect(gh.listJobs(1)).rejects.toThrow("it lacks Actions: read.");
    expect(permissionFor("PUT", `${R}/git/refs`)).toBe("Contents: write");
    expect(permissionFor("GET", `${R}/commits/x/check-runs`)).toBe("Checks: read");
    const message = await gh.createPullRequest({ head: "h", base: "master", title: "t", body: "b" }).catch((e: Error) => e.message);
    expect(message).not.toContain(TOKEN);
  });
  it("refuses to wait longer than the cap, and says how long it was asked to", async () => {
    on(list, { status: 429, headers: { "retry-after": "600" } });
    await expect(client().getRun(1)).rejects.toThrow("rate limited (status 429); asked to wait 600s");
    expect(sleeps).toEqual([]);
    expect(count(list)).toBe(1);
    sleeps = [];
    on(list, { status: 500 });
    await expect(client({ maxWaitMs: 2500 }).getRun(1)).rejects.toThrow("after 2 attempt(s)"); // the next wait, 2s, would pass the cap
    expect(sleeps).toEqual([1000]);
  });
});

describe("the token", () => {
  it("goes in every GitHub request as a bearer token, and never into any error or log line", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    const echo = { status: 500, body: `server echoes ${TOKEN} and ${TOKEN_B64}` };
    const messages: string[] = [];
    const attempt = async (call: () => Promise<unknown>) => {
      try {
        await call();
      } catch (error) {
        messages.push(String((error as Error).message));
      }
    };
    on(`GET ${LIST}`, echo);
    on(`GET ${R}/actions/runs/1/jobs`, { status: 404, body: `not found for ${TOKEN}` });
    on(`POST ${R}/actions/workflows/tests.yml/dispatches`, { status: 422, body: `bad ${TOKEN}` });
    on(`GET ${R}/pulls/3`, { status: 401, body: TOKEN_B64 });
    const gh = client();
    await attempt(() => gh.getRun(1));
    await attempt(() => gh.listJobs(1));
    await attempt(() => gh.dispatch({ ref: "r", only: "o", label: "l" }));
    await attempt(() => gh.mergePullRequest(3));
    // A failing fetch whose message carries the token, and an unusual cause.
    const leaky = client({
      fetch: (() => {
        throw Object.assign(new Error(`connect failed for Bearer ${TOKEN}`), { cause: { code: "ECONNRESET" } });
      }) as unknown as typeof fetch,
    });
    await attempt(() => leaky.getRun(1));
    expect(messages).toHaveLength(5);
    expect(messages[4]).toContain("(ECONNRESET)");
    for (const message of messages) {
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(TOKEN_B64);
    }
    expect(messages[1]).toContain("not found for [redacted]");
    expect(messages[3]).toContain("answered 401: [redacted]");
    for (const request of seen) expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });
});

describe("the crew's own pull requests: comments and closing", () => {
  const crewPull = (state = "open") => rawPull(5, { state, head: { ref: "pit-crew/exp-001", sha: "sha-5" } });
  const comments = `${R}/issues/5/comments`;

  it("lists the comments across pages", async () => {
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`GET ${comments}`, (s) => (s.query.get("page") === "2" ? { json: [{ body: "third" }, {}] } : { json: [{ body: "first" }, { body: "<!-- pit-crew:exp-001:verdict -->" }], headers: next(`${comments}?per_page=100&page=2`) }));
    expect(await client().listComments(5)).toEqual(["first", "<!-- pit-crew:exp-001:verdict -->", "third", ""]);
    expect(seen.filter((s) => s.path === comments).map((s) => s.query.get("per_page"))).toEqual(["100", "100"]);
  });
  it("posts one comment, redacted of secrets, and nothing else", async () => {
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`POST ${comments}`, { status: 201, json: { id: 1 } });
    await client().postComment(5, `Reason: the server said ${TOKEN} and ${TOKEN_B64}`);
    const post = seen.filter((s) => s.method === "POST");
    expect(post).toHaveLength(1);
    expect(JSON.parse(post[0]!.body)).toEqual({ body: "Reason: the server said [redacted] and [redacted]" });
    expect(post[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });
  it("does not comment on or close a pull request that is not the crew's, or one of another repository", async () => {
    on(`GET ${R}/pulls/5`, { json: rawPull(5) }); // head split-oracle
    on(`POST ${comments}`, { status: 201, json: {} });
    on(`PATCH ${R}/pulls/5`, { json: {} });
    const gh = client();
    await expect(gh.postComment(5, "x")).rejects.toThrow("pull request 5 is not one of the crew's: its branch does not start with pit-crew/");
    await expect(gh.closePullRequest(5)).rejects.toThrow(/not one of the crew's/);
    await expect(gh.listComments(5)).rejects.toThrow(/not one of the crew's/);
    expect(seen.filter((s) => s.method !== "GET")).toEqual([]);
    expect(() => client({ repo: "pit-crew" })).toThrow(/not kartikangiras\/pit-crew/);
    // Another prefix is another crew: only its own branches.
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    await expect(client({ branchPrefix: "other-crew" }).postComment(5, "x")).rejects.toThrow(/does not start with other-crew\//);
  });
  it("does not repeat a comment whose answer was lost: it looks, and the comment is there", async () => {
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`POST ${comments}`, { status: 502, body: "bad gateway" });
    on(`GET ${comments}`, { json: [{ body: "Verdict text\r\n<!-- m -->" }] });
    await client().postComment(5, "Verdict text\n<!-- m -->");
    expect(count(`POST ${comments}`)).toBe(1);
    expect(sleeps).toEqual([]);
  });
  it("says so when the answer was lost and the comment is not there, still without a second post", async () => {
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`POST ${comments}`, { destroy: true });
    on(`GET ${comments}`, { json: [{ body: "another" }] });
    await expect(client().postComment(5, "Verdict")).rejects.toThrow(/got no usable answer/);
    expect(count(`POST ${comments}`)).toBe(1);
  });
  it("waits out a rate limit on a comment, as on every write", async () => {
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`POST ${comments}`, (_s, call) => (call === 1 ? { status: 429, headers: { "retry-after": "3" } } : { status: 201, json: {} }));
    await client().postComment(5, "Verdict");
    expect(count(`POST ${comments}`)).toBe(2);
    expect(sleeps).toEqual([3000]);
  });
  it("closes an open pull request with PATCH, keeps the branch, and does nothing for one that is closed or merged", async () => {
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`PATCH ${R}/pulls/5`, { json: crewPull("closed") });
    const gh = client();
    await gh.closePullRequest(5);
    const patch = seen.filter((s) => s.method === "PATCH");
    expect(patch).toHaveLength(1);
    expect(JSON.parse(patch[0]!.body)).toEqual({ state: "closed" });
    expect(seen.some((s) => s.method === "DELETE")).toBe(false); // the branch stays
    on(`GET ${R}/pulls/5`, { json: crewPull("closed") });
    await gh.closePullRequest(5);
    expect(seen.filter((s) => s.method === "PATCH")).toHaveLength(1);
  });
  it("names the permission when GitHub refuses a comment or the closing", async () => {
    const denied = { status: 403, json: { message: "Resource not accessible by personal access token" } };
    on(`GET ${R}/pulls/5`, { json: crewPull() });
    on(`POST ${comments}`, denied);
    on(`PATCH ${R}/pulls/5`, denied);
    const gh = client();
    const a = (await gh.postComment(5, "x").catch((e: Error) => e)) as Error;
    expect(a.message).toContain("POST /repos/kartikangiras/typeorm/issues/5/comments answered 403");
    expect(a.message).toContain("it lacks Pull requests: write.");
    await expect(gh.closePullRequest(5)).rejects.toThrow("it lacks Pull requests: write.");
    expect(permissionFor("POST", `${R}/issues/5/comments`)).toBe("Pull requests: write");
    expect(permissionFor("GET", `${R}/issues/5/comments`)).toBe("Pull requests: read");
    expect(a.message).not.toContain(TOKEN);
  });
});

describe("reading a Link header", () => {
  it("finds the next page among several links, whatever the order, spacing and commas in the URL", () => {
    expect(nextLink(null)).toBeNull();
    expect(nextLink("")).toBeNull();
    expect(nextLink('<https://a/x?page=2>; rel="next", <https://a/x?page=9>; rel="last"')).toBe("https://a/x?page=2");
    expect(nextLink('<https://a/x?page=1>; rel="prev", <https://a/x?page=3>; rel="next"')).toBe("https://a/x?page=3");
    expect(nextLink('<https://a/x?ids=1,2>;rel="next"')).toBe("https://a/x?ids=1,2");
    expect(nextLink('<https://a/x>; foo="bar" ;  rel="next"')).toBe("https://a/x");
  });
  it("has no next page when there is none, or the header is broken", () => {
    expect(nextLink('<https://a/x?page=1>; rel="prev", <https://a/x?page=9>; rel="last"')).toBeNull();
    expect(nextLink('<https://a/x; rel="next"')).toBeNull();
    expect(nextLink('<>; rel="next"')).toBeNull();
    expect(nextLink('rel="next"')).toBeNull();
    expect(nextLink("<".repeat(50_000))).toBeNull(); // linear: no catastrophic backtracking
  });
});
