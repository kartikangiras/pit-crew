import { createProviderFromModel, runAgent, tool, type ModelProvider } from "@future-agi/omega-core";
import { isDatabaseName } from "./targets.ts";
import { estimateChange, type SimJob } from "./timekeeper/calculator.ts";
import { formatDuration } from "./util.ts";
import type { Modification, Pick } from "./types.ts";

/** How Omega's agents get their model: `OMEGA_MODEL` for real, a `scriptedModel` in tests. */
export interface AgentModel {
  /** The model id the agent is configured with, such as `anthropic:claude-sonnet-5-5`. */
  id: string;
  providers?: ModelProvider[];
}

/**
 * The model named by OMEGA_MODEL, with a provider built from `env` itself: its key and ANTHROPIC_BASE_URL are read from
 * the object we pass, never from process.env, so settings loaded from a file reach Omega without being put there.
 */
export function modelFromEnv(env: NodeJS.ProcessEnv = process.env): AgentModel {
  const id = env.OMEGA_MODEL?.trim();
  if (!id) throw new Error("OMEGA_MODEL is not set; name the model as vendor:model");
  return { id, providers: [createProviderFromModel(id, { env })] };
}

export interface AgentCall {
  content: string;
  costUsd: number;
}

/** Run one Omega agent once and say what it cost. */
export async function callAgent(
  model: AgentModel,
  spec: { name: string; instructions: string; tools?: ReturnType<typeof tool>[] },
  input: string,
): Promise<AgentCall> {
  const result = await runAgent(
    { name: spec.name, instructions: spec.instructions, model: model.id, tools: spec.tools ?? [] },
    input,
    model.providers ? { providers: model.providers } : {},
  );
  const usage = result.usage;
  const tokens = (usage?.inputTokens ?? 0) * 3e-6 + (usage?.outputTokens ?? 0) * 15e-6;
  return { content: typeof result.content === "string" ? result.content : "", costUsd: usage?.costUsd ?? usage?.providerReportedCost ?? tokens };
}

/** The first JSON object in a model's answer. */
export function extractJson<T>(text: string): T {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("the answer holds no JSON object");
  return JSON.parse(text.slice(start, end + 1)) as T;
}

export interface AnalystContext {
  /** Every job of a typical run, with its time. */
  jobs: SimJob[];
  /** Ideas not yet tried. */
  backlog: string[];
  /** One line per finished experiment. */
  history: string[];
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
Answer with one JSON object: {"idea","kind":"job"|"pipeline","db","modification":{"match","split"?,"scale"?,"durationMs"?,"setupMs"?,"readyAfterMs"?},"expectation","prompt"}.
"db" is the database of a job change, such as "oracle"; plain code works out the job names, artifacts and driver folder, so never name them.
"kind":"pipeline" is for a change to the order or number of jobs: "match" is a regular expression for the jobs it changes and "readyAfterMs" makes them wait so that others start first.
"prompt" is the exact task for the Mechanic, who edits files in the fork. Never split into three parts while the limit is 20 machines.`;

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

function cleanModification(args: Record<string, unknown>): Modification {
  const mod: Modification = { match: String(args.match ?? "") };
  for (const key of ["split", "scale", "durationMs", "setupMs", "readyAfterMs"] as const) {
    const value = args[key];
    if (typeof value === "number" && value > 0) mod[key] = value;
  }
  return mod;
}

export function validatePick(pick: Pick): Pick {
  for (const key of ["idea", "prompt"] as const) {
    if (typeof pick[key] !== "string" || pick[key] === "") throw new Error(`"${key}" is missing`);
  }
  if (pick.kind !== "job" && pick.kind !== "pipeline") throw new Error(`"kind" must be job or pipeline`);
  if ((pick.modification?.split ?? 1) >= 3) throw new Error("do not split into three or more parts while the limit is 20 machines");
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

