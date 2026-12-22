export type Verdict = "KEPT" | "THROWN_OUT" | "BLOCKED" | "YOUR_CALL";

export interface RunInfo {
  id: number;
  label: string;
  url: string;
  ref: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "timed_out" | null;
}

export interface JobInfo {
  name: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
  /** Name of the first step that failed, or null. GitHub's jobs API lists the steps. */
  failedStep: string | null;
}

export interface PullRequest {
  number: number;
  url: string;
  head: string;
  base: string;
  merged: boolean;
}

export interface GateResult {
  state: "pending" | "success" | "failure";
  /** SonarQube's findings, when the gate failed. */
  findings: string[];
  /** A warning for the log, such as a gate that seems never to have started. Never changes the state. */
  notice?: string;
}

/** Everything Pit Crew asks of GitHub. The real client may only write to the fork. */
export interface GitHubPort {
  /** The newest run with this label. `fresh` reads the run list again instead of using a list read in the last 30 seconds. */
  findRunByLabel(label: string, options?: { fresh?: boolean }): Promise<RunInfo | null>;
  dispatch(request: { ref: string; only: string; label: string }): Promise<void>;
  getRun(id: number): Promise<RunInfo>;
  listJobs(runId: number): Promise<JobInfo[]>;
  listArtifacts(runId: number): Promise<string[]>;
  /** Text of the single file inside an artifact, or null if the artifact is gone. */
  downloadArtifact(runId: number, artifact: string): Promise<string | null>;
  findPullRequest(head: string): Promise<PullRequest | null>;
  createPullRequest(request: { head: string; base: string; title: string; body: string }): Promise<PullRequest>;
  getGate(prNumber: number): Promise<GateResult>;
  mergePullRequest(prNumber: number): Promise<void>;
  /** The bodies of a pull request's comments (the crew's own pull requests only). */
  listComments(prNumber: number): Promise<string[]>;
  /** Posts one comment. If the answer is lost it looks before it gives up, so a comment is never posted twice. */
  postComment(prNumber: number, body: string): Promise<void>;
  /** Closes the pull request if it is still open; the branch stays. */
  closePullRequest(prNumber: number): Promise<void>;
}

/** Git work in the Mechanic's own checkout. Plain code, never Tirion. */
export interface CheckoutPort {
  /** Make `branch` exist locally and remotely, starting from `base`; no-op if it exists. */
  prepareBranch(branch: string, base: string): Promise<void>;
  /** Unified diff of `branch` against `base`. */
  diff(branch: string, base: string): Promise<string>;
  /** Commit everything and push; no-op if there is nothing new. Returns whether a commit was made. */
  commitAndPush(branch: string, message: string): Promise<boolean>;
  dir(): string;
}

export interface Evidence {
  cpu: string;
  passed: { file: string; name: string }[];
}

export interface Modification {
  /** Jobs whose name matches this regular expression are changed. */
  match: string;
  /** Replace each matching job by this many parts. */
  split?: number;
  /** Start-up time that every part repeats when splitting. Default 120000. */
  setupMs?: number;
  /** Matching jobs become ready this long after the first job is queued, so that others get machines first. */
  readyAfterMs?: number;
  /**
   * How the delay is made. `needs`: the delayed jobs depend (`needs:`) on a short timer job, a separate job that only waits;
   * the timer holds a machine, the delayed jobs do not. Never a sleep inside the delayed job, which would hold its machine
   * for the whole wait. A delay without this field is calculated as a sleep.
   */
  delayVia?: "needs";
  /** Multiply the duration of each matching job by this. */
  scale?: number;
  /** Set the duration of each matching job to this. */
  durationMs?: number;
}

export interface Pick {
  idea: string;
  kind: "job" | "pipeline";
  /** The database, such as `oracle`. Plain code works out job names, artifacts and driver folder from it. */
  db: string;
  modification: Modification;
  expectation: string;
  /** The task for the Mechanic. */
  prompt: string;
  /** Said by the Analyst when it offers an idea that was tried before: what is different this time. */
  different?: string;
}

export interface RoundResult {
  round: number;
  pass: boolean;
  reason: string;
  cpu: string | null;
  oldMedianMs: number | null;
  newMedianMs: number | null;
  reduction: number | null;
  calculatorFaster: boolean | null;
  runUrls: string[];
  oldRunIds: number[];
  newRunIds: number[];
  /** Only a person can settle this round: too few usable runs. */
  needsPerson?: boolean;
}

export interface CheckOutcome {
  name: string;
  pass: boolean;
  detail: string;
}

export interface InspectionResult {
  pass: boolean;
  checks: CheckOutcome[];
  bug: { file: string; description: string } | null;
  suspicions: string[];
}

export interface ExperimentRecord {
  id: string;
  pick?: { pick: Pick; estimateMs: number; baselineMs: number };
  change?: { branch: string; pr: PullRequest; sessionId: string; fixSessions: string[] };
  gate?: { passed: boolean; attempts: number; findings: string[] };
  rounds: RoundResult[];
  inspection?: InspectionResult;
  merged?: boolean;
  verdict?: Verdict;
  verdictReason?: string;
  /** Intent markers written before a side effect, so a restart can tell "maybe started" from "never started". */
  intents: Record<string, string>;
}
