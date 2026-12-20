import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IntentStore } from "./timekeeper/timekeeper.ts";
import type { ExperimentRecord } from "./types.ts";
import { appendJsonLine, readJson, writeJsonAtomic } from "./util.ts";

/** Everything for one night lives in `runs/<date>/`. */
export class RunDir {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    mkdirSync(join(root, "experiments"), { recursive: true });
    mkdirSync(join(root, "tirion"), { recursive: true });
  }

  experimentFile(id: string): string {
    return join(this.root, "experiments", `${id}.json`);
  }
  checkpointFile(id: string): string {
    return join(this.root, "experiments", `${id}.checkpoint.json`);
  }
  tirionDir(): string {
    return join(this.root, "tirion");
  }
}

export class ExperimentStore {
  private readonly dir: RunDir;

  constructor(dir: RunDir) {
    this.dir = dir;
  }

  load(id: string): ExperimentRecord {
    return readJson<ExperimentRecord>(this.dir.experimentFile(id)) ?? { id, rounds: [], intents: {} };
  }

  save(record: ExperimentRecord): void {
    writeJsonAtomic(this.dir.experimentFile(record.id), record);
  }

  update(id: string, change: (record: ExperimentRecord) => void): ExperimentRecord {
    const record = this.load(id);
    change(record);
    this.save(record);
    return record;
  }

  /** Side effects that may have started, such as `dispatch:exp-003/time-1/new-2`, for the whole night. */
  runIntents(): IntentStore {
    const file = join(this.dir.root, "intents.json");
    return {
      get: (key) => readJson<Record<string, string>>(file)?.[key],
      set: (key, value) => writeJsonAtomic(file, { ...readJson<Record<string, string>>(file), [key]: value }),
    };
  }

  intents(id: string, prefix = ""): IntentStore {
    return {
      get: (key) => this.load(id).intents[prefix + key],
      set: (key, value) => {
        this.update(id, (record) => {
          record.intents[prefix + key] = value;
        });
      },
    };
  }
}

export const DEFAULT_BUDGET_USD = 15;

/** Omega's model calls and Tirion's cost, added up. Keys make a restart count a cost only once. */
export class CostLedger {
  private readonly file: string;
  private readonly budgetUsd: number;

  constructor(dir: RunDir, budgetUsd = DEFAULT_BUDGET_USD) {
    this.file = join(dir.root, "cost.json");
    this.budgetUsd = budgetUsd;
  }

  private entries(): Record<string, { usd: number; kind: string }> {
    return readJson<Record<string, { usd: number; kind: string }>>(this.file) ?? {};
  }

  /** Record a cost under a fixed key; the same key again replaces it. */
  record(key: string, usd: number, kind: "omega" | "tirion"): void {
    const entries = this.entries();
    entries[key] = { usd, kind };
    writeJsonAtomic(this.file, entries);
  }

  totalUsd(kind?: "omega" | "tirion"): number {
    return Object.values(this.entries())
      .filter((entry) => kind === undefined || entry.kind === kind)
      .reduce((sum, entry) => sum + entry.usd, 0);
  }

  /** The spending limit, in US dollars. */
  get limitUsd(): number {
    return this.budgetUsd;
  }

  overBudget(): boolean {
    return this.totalUsd() >= this.budgetUsd;
  }
}

export interface LogEvent {
  ts: string;
  experiment: string;
  step: string;
  result: string;
  link?: string;
}

/** `log.jsonl` for machines and `log.md` for people: one line per event. */
export class EventLog {
  private readonly jsonl: string;
  private readonly md: string;
  private readonly now: () => Date;

  constructor(dir: RunDir, now: () => Date = () => new Date()) {
    this.jsonl = join(dir.root, "log.jsonl");
    this.md = join(dir.root, "log.md");
    this.now = now;
  }

  event(experiment: string, step: string, result: string, link?: string): void {
    const event: LogEvent = { ts: this.now().toISOString(), experiment, step, result, ...(link ? { link } : {}) };
    appendJsonLine(this.jsonl, event);
    appendFileSync(this.md, `- ${event.ts} **${experiment}** ${step}: ${result}${link ? ` ([run](${link}))` : ""}\n`);
  }
}
