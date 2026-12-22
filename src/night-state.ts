import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { byCode, readJson, writeJsonAtomic } from "./util.ts";

/** How long the night runs: `--hours <h>` or `--until HH:MM` (local time). */
export interface NightSpec {
  hours?: number;
  until?: string;
}

export const specText = (spec: NightSpec): string => (spec.hours !== undefined ? `hours:${spec.hours}` : `until:${spec.until}`);

/** `HH:MM` as `[hours, minutes]`; null when it is not a time of day. */
export function parseClock(text: string): [number, number] | null {
  const colon = text.indexOf(":");
  if (colon < 1 || colon > 2 || text.length - colon !== 3) return null;
  const hours = text.slice(0, colon);
  const minutes = text.slice(colon + 1);
  const digits = (s: string) => [...s].every((c) => c >= "0" && c <= "9");
  if (!digits(hours) || !digits(minutes)) return null;
  const h = Number(hours);
  const m = Number(minutes);
  return h < 24 && m < 60 ? [h, m] : null;
}

/** When the night ends: `hours` from now, or the next `HH:MM` after now. */
export function endTime(spec: NightSpec, now: Date): Date {
  if (spec.hours !== undefined) return new Date(now.getTime() + spec.hours * 3_600_000);
  const clock = parseClock(spec.until ?? "");
  if (clock === null) throw new Error(`${spec.until} is not a time of day (HH:MM)`);
  const end = new Date(now);
  end.setHours(clock[0], clock[1], 0, 0);
  if (end.getTime() <= now.getTime()) end.setDate(end.getDate() + 1);
  return end;
}

export interface NightState {
  /** The night's folder under `runs/`: the date it began. */
  date: string;
  spec: string;
  startedAt: string;
  /** Fixed when the night begins and never changed, so a restart keeps it. */
  endsAt: string;
  budgetUsd: number;
  /** The experiments this night ran or finished, in order. */
  experiments: { id: string; date: string }[];
  /** Why the loop stopped starting experiments. */
  stopReason?: string;
  /** A permanent error stopped the night: what it said. */
  fatal?: string;
  done?: boolean;
  /** When the night's work ended (before the report was written): with `startedAt` it gives how long the night ran. */
  finishedAt?: string;
}

/** One whole-pipeline run of master in the end-of-night comparison or a re-measurement. */
export interface MasterRun {
  url: string;
  id: number;
  conclusion: string | null;
  usable: boolean;
  stageMs: number | null;
}

/** What the end-of-night comparison found, saved as `final.json`. */
export interface FinalRecord {
  ranAt: string;
  /** Old records only: nothing was kept, so the comparison was skipped. The comparison now always runs. */
  skipped: boolean;
  /** Nothing was kept tonight, so the runs only re-measure master against the baseline; no gain is claimed. */
  nothingKept?: boolean;
  keptIds: string[];
  beforeMs: number;
  afterMs: number | null;
  worstWaitMs: number | null;
  keep: boolean | null;
  reason: string;
  runs: MasterRun[];
}

/** The runs that re-measure master with the time left after the comparison, saved as `remeasure.json`. */
export interface RemeasureRecord {
  runs: MasterRun[];
}

export const nightFile = (dir: string): string => join(dir, "night.json");
export const finalFile = (dir: string): string => join(dir, "final.json");
export const morningFile = (dir: string): string => join(dir, "morning.md");
export const remeasureFile = (dir: string): string => join(dir, "remeasure.json");

export const loadNight = (dir: string): NightState | null => readJson<NightState>(nightFile(dir));
export const saveNight = (dir: string, state: NightState): void => writeJsonAtomic(nightFile(dir), state);

/** A night that was killed or stopped before its end is resumed by the same command, until this long after its end. */
export const RESUME_WINDOW_MS = 12 * 3_600_000;

/** The newest night with the same spec that is not done and not long over. */
export function findOpenNight(runsRoot: string, spec: NightSpec, now: Date): { dir: string; state: NightState } | null {
  if (!existsSync(runsRoot)) return null;
  let best: { dir: string; state: NightState } | null = null;
  for (const date of readdirSync(runsRoot).sort(byCode)) {
    const dir = join(runsRoot, date);
    const state = loadNight(dir);
    if (state === null || state.done === true || state.spec !== specText(spec)) continue;
    if (now.getTime() > Date.parse(state.endsAt) + RESUME_WINDOW_MS) continue;
    if (best === null || state.startedAt > best.state.startedAt) best = { dir, state };
  }
  return best;
}
