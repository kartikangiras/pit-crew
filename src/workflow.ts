import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type { Experiment } from "./experiment.ts";
import type { RunDir } from "./store.ts";
import type { ExperimentRecord } from "./types.ts";
import { readJson, writeJsonAtomic } from "./util.ts";

export const STEPS = ["pick", "change", "gate", "time", "inspect", "confirm", "merge", "record"] as const;

/** Each experiment is its own small workflow with a fixed id, so its step count never reaches the 64-step limit. */
export function experimentWorkflow(id: string) {
  return defineWorkflow({
    id: `workflow-${id}`,
    name: `Pit Crew experiment ${id}`,
    steps: [
      inputStep(),
      ...STEPS.map((name) => toolStep(name, `step_${name}`, { arguments: { id: "{{input.id}}" } })),
      outputStep("final", { inputFrom: "nodes.record.content" }),
    ],
  }).workflow;
}

interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: { phase: string } & Record<string, unknown>;
}

export function createRunner(experiment: Experiment, onCheckpoint: (saved: SavedCheckpoint) => void, failure: { error?: unknown } = {}) {
  const tools = new ToolRegistry();
  for (const name of STEPS) {
    tools.register(
      tool({
        name: `step_${name}`,
        description: `Run the ${name} step of an experiment.`,
        inputSchema: { id: "string" },
        // The step looks for what it already started, so a repeat after a kill is safe.
        execute: async ({ id }: { id: string }) => {
          try {
            return await experiment.step(name, id);
          } catch (error) {
            failure.error = error; // the runner masks a tool's error, so keep the real one
            throw error;
          }
        },
      }),
    );
  }
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  return new AgentWorkflowRunner({
    runtime,
    agents: [],
    onEvent: (event) => {
      if (event.kind !== "workflow.checkpointed") return;
      onCheckpoint({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint as unknown as SavedCheckpoint["checkpoint"] });
    },
  });
}

/**
 * Run experiment `id` to its end. A saved checkpoint is resumed, and a finished one is not run again.
 * Checkpoints are written to a temporary name and renamed.
 */
export async function runExperiment(experiment: Experiment, runDir: RunDir, id: string, load: () => ExperimentRecord): Promise<ExperimentRecord> {
  const file = runDir.checkpointFile(id);
  const saved = readJson<SavedCheckpoint>(file);
  if (saved?.checkpoint.phase === "finished") return load();
  const failure: { error?: unknown } = {};
  const runner = createRunner(experiment, (checkpoint) => writeJsonAtomic(file, checkpoint), failure);
  const workflow = experimentWorkflow(id);
  const input = { input: { id } };
  const run = saved
    ? await runner.resume(workflow, input, { checkpoint: saved.checkpoint as never })
    : await runner.run(workflow, input);
  if (run.status !== "succeeded") {
    if (failure.error instanceof Error) throw failure.error;
    throw new Error(`experiment ${id} stopped at status ${run.status}${run.statusReason ? `: ${run.statusReason}` : ""}`);
  }
  return load();
}
