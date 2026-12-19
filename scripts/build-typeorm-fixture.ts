// Rebuilds test/data/typeorm-13-runs.json from the raw job lists in .work/stage-3/runs/<id>.json.
// Each raw file is `gh api "repos/typeorm/typeorm/actions/runs/<id>/jobs?per_page=100&filter=latest"`.
// Run it with: node scripts/build-typeorm-fixture.ts
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const RUN_IDS = [
  46986145669, 46629984595, 46427233217, 46331471691, 46300899698, 46294799386, 46142980020, 46078024784, 45488404604, 45162661890, 43971713185,
  43214722954, 43204557963,
];

interface RawStep {
  name: string;
  started_at: string | null;
  completed_at: string | null;
  [key: string]: unknown;
}
interface RawJob {
  name: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  conclusion: string | null;
  steps?: RawStep[];
  [key: string]: unknown;
}

export function trimRun(id: number, raw: { total_count: number; jobs: RawJob[] }) {
  if (raw.total_count !== raw.jobs.length) throw new Error(`run ${id}: ${raw.jobs.length} jobs read of ${raw.total_count}`);
  return {
    id,
    jobs: raw.jobs.map((job) => ({
      name: job.name,
      created_at: job.created_at,
      started_at: job.started_at,
      completed_at: job.completed_at,
      conclusion: job.conclusion,
      steps: (job.steps ?? []).map((step) => ({ name: step.name, started_at: step.started_at, completed_at: step.completed_at })),
    })),
  };
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runs = RUN_IDS.map((id) => trimRun(id, JSON.parse(readFileSync(join(root, ".work", "stage-3", "runs", `${id}.json`), "utf8"))));
writeFileSync(join(root, "test", "data", "typeorm-13-runs.json"), `${JSON.stringify({ runs })}\n`);
console.log(`wrote ${runs.length} runs, ${runs.reduce((n, r) => n + r.jobs.length, 0)} jobs`);
