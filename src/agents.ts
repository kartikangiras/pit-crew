import { AnthropicMessagesProvider, createProviderFromModel, createRetryingModelProvider, runAgent, tool, withRefusedRetry, type ModelProvider } from "@future-agi/omega-core";
import { isDatabaseName } from "./targets.ts";
import { estimateChange, type SimJob } from "./timekeeper/calculator.ts";
import { formatDuration } from "./util.ts";
import type { Modification, Pick } from "./types.ts";

/** How Omega's agents get their model: `OMEGA_MODEL` for real, a `scriptedModel` in tests. */
export interface AgentModel {
  /** The model id the agent is configured with, such as `anthropic:claude-sonnet-5-5`. */
  id: string;
  providers?: ModelProvider[];
  /** The output allowance an agent gets when its spec names none: what the provider would apply by itself. */
  defaultMaxOutputTokens?: number;
}

/**
 * The most tokens the Reporter's answer may have. A long night's report (twenty experiments, each with its links and checks)
 * runs to well over the few thousand tokens a provider allows by default, and a report cut part-way is refused.
 */
export const REPORTER_MAX_OUTPUT_TOKENS = 32_000;

/** What Omega's Anthropic provider sends as `max_tokens` when nothing else is set (AnthropicMessagesOptions.maxTokens). */
const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

/** The base URL as Omega reads it from ANTHROPIC_BASE_URL: no trailing slash, and no /v1 or /v1/messages the provider adds itself. */
function anthropicBaseUrl(raw: string): string {
  let url = raw;
  while (url.endsWith("/")) url = url.slice(0, -1);
  for (const suffix of ["/v1/messages", "/v1"]) {
    if (url.toLowerCase().endsWith(suffix)) return url.slice(0, url.length - suffix.length);
  }
  return url;
}

/**
 * The model named by OMEGA_MODEL, with a provider built from `env` itself: its key and ANTHROPIC_BASE_URL are read from
 * the object we pass, never from process.env, so settings loaded from a file reach Omega without being put there.
 *
 * Omega's Anthropic provider sends the LOWER of a request's `maxOutputTokens` and its own `maxTokens` option (4096 unless
 * set), and `createProviderFromModel` offers no way to set that option, so a larger allowance never reaches the model.
 * For `anthropic:` and `claude:` models the crew therefore builds the provider itself, with the ceiling raised to the
 * Reporter's allowance; the other agents keep the 4096 they always had through `defaultMaxOutputTokens`.
 */
export function modelFromEnv(env: NodeJS.ProcessEnv = process.env, options: { fetch?: typeof fetch } = {}): AgentModel {
  const id = env.OMEGA_MODEL?.trim();
  if (!id) throw new Error("OMEGA_MODEL is not set; name the model as vendor:model");
  const vendor = id.slice(0, Math.max(0, id.indexOf(":"))).toLowerCase();
  if (vendor !== "anthropic" && vendor !== "claude") {
    return { id, providers: [createProviderFromModel(id, { env, ...(options.fetch ? { fetch: options.fetch } : {}) })] };
  }
  const setting = (name: string): string => env[name]?.trim() ?? "";
  const apiKey = setting("ANTHROPIC_API_KEY") || setting("ANTHROPIC_AUTH_TOKEN");
  const base = env.ANTHROPIC_BASE_URL?.trim();
  const baseUrl = base ? anthropicBaseUrl(base) : undefined;
  const provider = new AnthropicMessagesProvider({
    id,
    model: id.slice(id.indexOf(":") + 1),
    authMode: "apiKey",
    token: () => apiKey,
    maxTokens: REPORTER_MAX_OUTPUT_TOKENS,
    ...(baseUrl ? { baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(env.OMEGA_ANTHROPIC_SERVER_TOOLS?.trim().toLowerCase() === "off" ? { serverTools: false as const } : {}),
  });
  // The retry createProviderFromModel puts round every provider it builds, unless OMEGA_MODEL_RETRY turns it off.
  const retry = !["off", "0", "false"].includes((env.OMEGA_MODEL_RETRY?.trim() ?? "").toLowerCase());
  return {
    id,
    providers: [retry ? createRetryingModelProvider(provider, withRefusedRetry({})) : provider],
    defaultMaxOutputTokens: ANTHROPIC_DEFAULT_MAX_TOKENS,
  };
}

export interface AgentCall {
  content: string;
  costUsd: number;
  /** Set when the model stopped because its answer reached the output limit: the answer in `content` is cut part-way. */
  cut?: { tokens: number | undefined };
}

/** Run one Omega agent once and say what it cost. */
export async function callAgent(
  model: AgentModel,
  spec: { name: string; instructions: string; tools?: ReturnType<typeof tool>[]; maxOutputTokens?: number },
  input: string,
): Promise<AgentCall> {
  const allowance = spec.maxOutputTokens ?? model.defaultMaxOutputTokens;
  const result = await runAgent(
    { name: spec.name, instructions: spec.instructions, model: model.id, tools: spec.tools ?? [] },
    input,
    {
      ...(model.providers ? { providers: model.providers } : {}),
      // An explicit allowance for the answer (run.modelSettings): it reaches the request only up to the provider's own ceiling, see modelFromEnv.
      ...(allowance === undefined ? {} : { run: { modelSettings: { maxOutputTokens: allowance } } }),
    },
  );
  const usage = result.usage;
  const tokens = (usage?.inputTokens ?? 0) * 3e-6 + (usage?.outputTokens ?? 0) * 15e-6;
  return {
    content: typeof result.content === "string" ? result.content : "",
    costUsd: usage?.costUsd ?? usage?.providerReportedCost ?? tokens,
    // RunOutput.outputTruncation: the provider stopped the answer at its output limit (Anthropic's stop_reason max_tokens).
    ...(result.outputTruncation?.reason === "output_limit" ? { cut: { tokens: allowance } } : {}),
  };
}

/** The first JSON object in a model's answer. */
export function extractJson<T>(text: string): T {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("the answer holds no JSON object");
  return JSON.parse(text.slice(start, end + 1)) as T;
}

/** An idea that an earlier experiment, on any night, already tried, with what came of it. */
export interface TriedIdea {
  idea: string;
  /** What the idea changes, so the same change in other words is still recognised. See `ideaKey`. */
  key: string;
  verdict: string;
  reason: string;
}

/** The change an idea makes, in a form that does not depend on the words the Analyst used for it. */
export function ideaKey(pick: Pick): string {
  const m: Partial<Modification> = pick.modification ?? {}; // a record may be old or edited by hand
  const parts = [pick.kind, pick.db, `split${m.split ?? 1}`, `scale${m.scale ?? 1}`, `duration${m.durationMs ?? ""}`, `ready${m.readyAfterMs ?? 0}`];
  return pick.kind === "pipeline" ? `${parts.join(":")}:${m.match}` : parts.join(":");
}

const MIN_DIFFERENCE = 12;

export interface AnalystContext {
  /** Every job of a typical run, with its time. */
  jobs: SimJob[];
  /** Ideas not yet tried. */
  backlog: string[];
  /** One line per finished experiment. */
  history: string[];
  /** The same experiments as data, for the rule that a thrown-out idea is not offered again without a difference. */
  tried?: TriedIdea[];
  /** Text the Analyst has read: timings, logs. */
  notes?: string;
}

export interface Pitch {
  pick: Pick;
  estimateMs: number;
  baselineMs: number;
}

const ANALYST_INSTRUCTIONS = `You are the Analyst of Pit Crew. Pick ONE change that makes the test stage of the TypeORM
pipeline faster. Use the calculator tool to test the idea before you answer: it simulates the stage with 20 machines.
Answer with one JSON object: {"idea","kind":"job"|"pipeline","db","modification":{"match","split"?,"scale"?,"durationMs"?,"setupMs"?,"readyAfterMs"?,"delayVia"?:"needs"},"expectation","prompt"}.
"db" is the database of a job change, such as "oracle"; plain code works out the job names, artifacts and driver folder, so never name them.
"kind":"pipeline" is for a change to the order or number of jobs: "match" is a regular expression for the jobs it changes and "readyAfterMs" makes them wait so that others start first.
A job is delayed ONLY by making it depend (needs:) on a short timer job: a separate job that only waits and holds one machine while it does. Never sleep inside the delayed job: a sleep holds that job's machine for the whole wait, so it frees nothing for the long jobs.
Whenever you delay jobs, set "delayVia":"needs" in the modification; a delay without it is refused. The calculator then counts the delayed jobs as holding no machine and adds the timer job (about 15 s of start-up plus the delay) to the table.
TypeORM's test jobs are matrix calls of reusable workflows, so delaying some matrix entries means giving them their own call (a separate job with its own needs:) instead of editing the matrix.
"prompt" is the exact task for the Mechanic, who edits files in the fork. Never split into three parts while the limit is 20 machines.
The list "Finished so far" holds every experiment of every night with its verdict and the reason. Never offer a KEPT idea again (it is already in master).
Never offer an idea that was thrown out, blocked or left for a person unless you add a field "different" that says what is different this time, in a sentence.
When the backlog is used up, read the timings and the finished list and offer anything else the job table shows.`;

/** Every job with its time and how much of it is tests, for the Analyst's prompt. */
export function describeJobs(jobs: readonly SimJob[]): string {
  return jobs
    .map((job) => `- ${job.name}: ${formatDuration(job.durationMs)} in all${job.testMs === undefined ? "" : `, ${formatDuration(job.testMs)} of tests`}`)
    .join("\n");
}

/** The Analyst: an Omega agent with a model. Its estimate is recomputed by plain code, never taken from the model. */
export class Analyst {
  private readonly model: AgentModel;
  costUsd = 0;

  constructor(model: AgentModel) {
    this.model = model;
  }

  /** Returns null when the model offers nothing the calculator says would help. */
  async pick(context: AnalystContext, attempts = 2): Promise<Pitch | null> {
    const calculator = tool({
      name: "calculator",
      description: "Estimate the whole test stage, in ms, before and after a change to the job table.",
      inputSchema: {
        type: "object",
        properties: {
          match: { type: "string", description: "Regular expression for the job names to change" },
          readyAfterMs: { type: "number", description: "Matching jobs become ready this long after the first job is queued" },
          delayVia: { type: "string", enum: ["needs"], description: "How the delay is made: the jobs depend (needs:) on a timer job. Set it whenever readyAfterMs is set; without it the delay is a sleep inside the job and holds its machine" },
          split: { type: "number", description: "Number of parts to split each job into" },
          scale: { type: "number", description: "Multiply each job's duration by this" },
          durationMs: { type: "number", description: "Set each job's duration to this" },
          setupMs: { type: "number", description: "Start-up time each part repeats" },
        },
        required: ["match"],
      },
      execute: (args) => {
        const mod = cleanModification(args as Record<string, unknown>);
        const estimate = estimateChange(context.jobs, mod);
        return { baselineMs: Math.round(estimate.baselineMs), estimateMs: Math.round(estimate.estimateMs) };
      },
    });
    let feedback = "";
    for (let attempt = 0; attempt < attempts; attempt++) {
      const call = await callAgent(
        this.model,
        { name: "Analyst", instructions: ANALYST_INSTRUCTIONS, tools: [calculator] },
        [
          `Jobs of a typical run:\n${describeJobs(context.jobs)}`,
          `Backlog (try these first, in order):\n${context.backlog.map((idea, i) => `${i + 1}. ${idea}`).join("\n")}`,
          `Finished so far:\n${context.history.join("\n") || "nothing yet"}`,
          context.notes ? `Notes:\n${context.notes}` : "",
          feedback,
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
      this.costUsd += call.costUsd;
      let pick: Pick;
      try {
        pick = validatePick(extractJson<Pick>(call.content));
      } catch (error) {
        feedback = `Your last answer was unusable: ${(error as Error).message}. Answer with the JSON object only.`;
        continue;
      }
      const repeat = repeatProblem(pick, context.tried ?? []);
      if (repeat !== null) {
        feedback = repeat;
        continue;
      }
      const estimate = estimateChange(context.jobs, pick.modification);
      if (!(estimate.estimateMs < estimate.baselineMs)) {
        feedback = `The calculator says "${pick.idea}" does not make the stage faster (${Math.round(estimate.baselineMs)} ms to ${Math.round(estimate.estimateMs)} ms). Pick another idea.`;
        continue;
      }
      return { pick, estimateMs: estimate.estimateMs, baselineMs: estimate.baselineMs };
    }
    return null;
  }
}

const normalize = (text: string): string =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]/)
    .filter(Boolean)
    .join(" ");

/** Why this idea may not be offered again, or null. A kept idea never; any other only with a stated difference. */
export function repeatProblem(pick: Pick, tried: readonly TriedIdea[]): string | null {
  const key = ideaKey(pick);
  const idea = normalize(pick.idea);
  const earlier = tried.find((t) => t.key === key || normalize(t.idea) === idea);
  if (earlier === undefined) return null;
  if (earlier.verdict === "KEPT") return `"${pick.idea}" was already kept (${earlier.reason}); it is in master. Pick another idea.`;
  if ((pick.different ?? "").trim().length >= MIN_DIFFERENCE) return null;
  return `"${pick.idea}" is the same as "${earlier.idea}", which ended ${earlier.verdict}: ${earlier.reason}. Pick another idea, or add a "different" field that says what is different this time.`;
}

function cleanModification(args: Record<string, unknown>): Modification {
  const mod: Modification = { match: String(args.match ?? "") };
  for (const key of ["split", "scale", "durationMs", "setupMs", "readyAfterMs"] as const) {
    const value = args[key];
    if (typeof value === "number" && value > 0) mod[key] = value;
  }
  if (args.delayVia === "needs") mod.delayVia = "needs";
  return mod;
}

export function validatePick(pick: Pick): Pick {
  for (const key of ["idea", "prompt"] as const) {
    if (typeof pick[key] !== "string" || pick[key] === "") throw new Error(`"${key}" is missing`);
  }
  if (pick.kind !== "job" && pick.kind !== "pipeline") throw new Error(`"kind" must be job or pipeline`);
  if ((pick.modification?.split ?? 1) >= 3) throw new Error("do not split into three or more parts while the limit is 20 machines");
  if ((pick.modification?.readyAfterMs ?? 0) > 0 && pick.modification?.delayVia !== "needs") {
    throw new Error('a delay is made only through needs: set "delayVia":"needs" in the modification (the delayed jobs depend on a short timer job; never a sleep inside a job)');
  }
  if (pick.kind === "job") {
    if (typeof pick.db !== "string" || !isDatabaseName(pick.db)) throw new Error(`"db" must be a database name such as oracle`);
    // Plain code decides which jobs the change touches.
    return { ...pick, expectation: pick.expectation ?? "", modification: { ...pick.modification, match: ` / ${pick.db}( \\(\\d+\\))?$` } };
  }
  if (typeof pick.modification?.match !== "string") throw new Error(`"modification.match" is missing`);
  return { ...pick, db: "all", expectation: pick.expectation ?? "" };
}

export interface BugReport {
  file: string;
  description: string;
  /** What the Mechanic must change, in words. */
  instruction: string;
  suspicions: string[];
}

const INSPECTOR_INSTRUCTIONS = `You are the Inspector of Pit Crew. Assume the speed-up is a cheat and try to prove it.
Read the diff. Describe ONE bug that this change might let through, in code that only this database uses.
Answer with one JSON object: {"file","description","instruction","suspicions":[string]}.
"instruction" tells the Mechanic exactly how to plant the bug on a throwaway branch. "suspicions" lists every way the diff could hide skipped tests.`;

/** The Inspector: an Omega agent with a model. The checks that decide are plain code. */
export class InspectorAgent {
  private readonly model: AgentModel;
  costUsd = 0;

  constructor(model: AgentModel) {
    this.model = model;
  }

  async describeBug(input: { diff: string; driverDir: string; only: string; avoid?: string[] }): Promise<BugReport> {
    const call = await callAgent(
      this.model,
      { name: "Inspector", instructions: INSPECTOR_INSTRUCTIONS },
      `Job: ${input.only}\nDriver folder: ${input.driverDir}\n${(input.avoid ?? []).map((line) => `Not this: ${line}\n`).join("")}\nDiff:\n${input.diff}`,
    );
    this.costUsd += call.costUsd;
    const bug = extractJson<BugReport>(call.content);
    if (!bug.file || !bug.instruction) throw new Error("the Inspector's bug has no file or instruction");
    return { ...bug, suspicions: bug.suspicions ?? [] };
  }
}


const REPORTER_INSTRUCTIONS = `You are the Reporter of Pit Crew. Write the morning report as Markdown from the FACTS you are given, and from nothing else.
Rules: copy every number, time, amount, id and link exactly as it appears in the facts; never calculate a new number and never round; do not number list items.
The line in the facts that begins "Stage time", "Nothing was kept" or "The night did not" is the headline: put it right under the title, copied word for word.
Use these sections, in this order: "# Morning report" with the headline first (stage time before and after), "## Experiments" (each with its verdict, the reason and its links: pull request, runs, Inspector checks),
"## Needs you (YOUR CALL)", "## Thrown out and why", "## Spending". If a section has nothing in it, say so in one line.`;

/** Anything that can turn the night's facts into a report; the Reporter is one, the tests have another. */
export interface ReportSource {
  /** Write the report for these facts. `problem` names what was wrong with the last try, if any. */
  write(facts: string, problem?: string): Promise<string>;
  costUsd: number;
  /** Set by `write` when the last answer was cut at the output limit, else undefined: "the Reporter's answer was cut at the output limit of N tokens". */
  cutNote?: string | undefined;
}

/** The Reporter: an Omega agent with a model. It only writes up facts that plain code gathered from saved records. */
export class Reporter implements ReportSource {
  private readonly model: AgentModel;
  costUsd = 0;
  cutNote: string | undefined;

  constructor(model: AgentModel) {
    this.model = model;
  }

  async write(facts: string, problem?: string): Promise<string> {
    const call = await callAgent(
      this.model,
      { name: "Reporter", instructions: REPORTER_INSTRUCTIONS, maxOutputTokens: REPORTER_MAX_OUTPUT_TOKENS },
      `FACTS:\n${facts}${problem ? `\n\nYour last report was refused: ${problem}\nWrite it again.` : ""}`,
    );
    this.costUsd += call.costUsd;
    this.cutNote = call.cut ? `the Reporter's answer was cut at the output limit${call.cut.tokens === undefined ? "" : ` of ${call.cut.tokens} tokens`}` : undefined;
    return call.content;
  }
}
