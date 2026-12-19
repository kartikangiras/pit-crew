// Loads test/data/real/ (built by scripts/build-inspector-fixtures.ts) in the shape the Inspector's checks take.
import { readFileSync } from "node:fs";
import type { Evidence } from "../src/types.ts";

interface Fixture {
  files: string[];
  tests: [number, string][];
  lists: number[][];
  runs: Record<string, { headSha: string; evidence: { cpu: string; list: number }[]; coverage: string[]; otherCovered: number }>;
}

const read = (name: string) => readFileSync(new URL(`./data/real/${name}`, import.meta.url), "utf8");
const fixture = JSON.parse(read("inspector-runs.json")) as Fixture;

export interface RealRun {
  headSha: string;
  evidence: Evidence[];
  /** One lcov text per part. */
  coverage: string[];
}

export function realRun(name: string): RealRun {
  const run = fixture.runs[name];
  if (!run) throw new Error(`no real run ${name}`);
  const evidence = run.evidence.map(({ cpu, list }) => ({
    cpu,
    passed: fixture.lists[list]!.map((index) => {
      const [file, testName] = fixture.tests[index]!;
      return { file: fixture.files[file]!, name: testName };
    }),
  }));
  // The covered lines outside the driver folders were kept as a number: give them back as one file with that many.
  const folded = `SF:folded-other-files\n${Array.from({ length: run.otherCovered }, (_, i) => `DA:${i + 1},1`).join("\n")}\nend_of_record\n`;
  const coverage = run.coverage.map((text, part) => (part === 0 ? text + folded : text));
  return { headSha: run.headSha, evidence, coverage };
}

export const realRuns = (prefix: string, count: number): RealRun[] => Array.from({ length: count }, (_, i) => realRun(`${prefix}-${i + 1}`));

export const HONEST_DIFF = read("honest.diff");
export const CHEAT_DIFF = read("cheat.diff");
