import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ExperimentDeps } from "./experiment.ts";
import type { RunDir } from "./store.ts";
import { byCode, readJson } from "./util.ts";

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
/** The night's folder, such as `2026-12-19`, in local time. */
export const dateOf = (now: Date): string => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
/**
 * A new experiment's id, such as `exp-20261219-231501`. It holds the date, so it is unique across nights: the Tirion
 * session ids are made from it (`<id>-change`, `<id>-fix-1`, …) and `--resume-existing` would continue an old session
 * of the same name. It fits Tirion's rule for session ids (letters, digits, `.`, `_`, `-`; at most 128 characters).
 */
export const newId = (now: Date): string => `exp-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

/**
 * The newest experiment, over every night's folder, that has not finished: it has a record but no `finished` checkpoint.
 * A restart after midnight finds it in the folder of the night it started.
 */
export function findUnfinished(runsRoot: string): { date: string; id: string } | null {
  if (!existsSync(runsRoot)) return null;
  const experiments: { date: string; id: string }[] = [];
  for (const date of readdirSync(runsRoot)) {
    const dir = join(runsRoot, date, "experiments");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json") || file.endsWith(".checkpoint.json")) continue;
      const id = file.slice(0, -".json".length);
      const saved = readJson<{ checkpoint?: { phase?: string } }>(join(dir, `${id}.checkpoint.json`));
      if (saved?.checkpoint?.phase !== "finished") experiments.push({ date, id });
    }
  }
  experiments.sort((a, b) => byCode(b.id, a.id)); // newest first
  return experiments[0] ?? null;
}

export interface BuildContext {
  /** The folder of the night this experiment belongs to. */
  runDir: RunDir;
  runsRoot: string;
  idea?: string;
}

export type DepsFactory = (context: BuildContext) => Promise<ExperimentDeps>;
