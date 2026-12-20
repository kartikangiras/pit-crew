// Rebuilds test/data/real/ from the real CI results under .work (see README, "Are the calculator and the Inspector right?").
//   .work/first-runs/{old,new}-N   oracle-22 on master and on split-oracle (two parts each)
//   .work/inspect/inspect-{old,cheat}-N   sqljs-22 on master and on the `skip: true` cheat branch
//   .work/stage-3/{honest,cheat}.diff
// Run it with: node scripts/build-inspector-fixtures.ts
//
// What is kept, so that every check gives the same answer as on the raw files:
//  - evidence: every test name once (`tests`), each distinct list of passed tests once (`lists`, as indexes), and each
//    run's evidence files as `{ cpu, list }`;
//  - coverage: every DA line of the files in src/driver/oracle and src/driver/sqljs. The checks also compare the
//    number of covered lines in the whole run, so for all other files only that number is kept (`otherCovered`, the
//    covered lines of the run's parts added up); test/real-data.ts turns it back into a file with that many covered lines.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeCoverage, parseLcov, type Coverage } from "../src/inspector/checks.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = join(root, ".work");
const out = join(root, "test", "data", "real");
const KEEP_DIRS = ["src/driver/oracle", "src/driver/sqljs"];
const keep = (file: string) => KEEP_DIRS.some((dir) => file.includes(dir));

const tests: [number, string][] = [];
const files: string[] = [];
const testIndex = new Map<string, number>();
const fileIndex = new Map<string, number>();
const lists: number[][] = [];
const listIndex = new Map<string, number>();

function indexOfTest(file: string, name: string): number {
  const key = `${file}\u0000${name}`;
  let index = testIndex.get(key);
  if (index === undefined) {
    let f = fileIndex.get(file);
    if (f === undefined) {
      f = files.push(file) - 1;
      fileIndex.set(file, f);
    }
    index = tests.push([f, name]) - 1;
    testIndex.set(key, index);
  }
  return index;
}

function indexOfList(passed: { file: string; name: string }[]): number {
  const list = passed.map((test) => indexOfTest(test.file, test.name));
  const key = list.join(",");
  let index = listIndex.get(key);
  if (index === undefined) {
    index = lists.push(list) - 1;
    listIndex.set(key, index);
  }
  return index;
}

const coveredLines = (coverage: Coverage, filter: (file: string) => boolean): number => {
  let n = 0;
  for (const [file, lines] of coverage) if (filter(file)) for (const hits of lines.values()) if (hits > 0) n++;
  return n;
};

function trimCoverage(parts: string[]): { coverage: string[]; otherCovered: number } {
  const parsed = parts.map(parseLcov);
  const outside = coveredLines(mergeCoverage(parsed), (file) => !keep(file));
  const trimmed = parsed.map((coverage) => {
    let text = "";
    for (const [file, lines] of coverage) {
      if (!keep(file)) continue;
      text += `SF:${file}\n${[...lines].map(([no, hits]) => `DA:${no},${hits}`).join("\n")}\nend_of_record\n`;
    }
    return text;
  });
  const kept = coveredLines(mergeCoverage(trimmed.map(parseLcov)), () => true);
  const original = coveredLines(mergeCoverage(parsed), () => true);
  if (kept + outside !== original) throw new Error(`covered lines changed: ${original} -> ${kept + outside}`);
  return { coverage: trimmed, otherCovered: outside };
}

interface FixtureRun {
  headSha: string;
  evidence: { cpu: string; list: number }[];
  coverage: string[];
  otherCovered: number;
}

function readRun(dir: string): FixtureRun {
  const artifacts = join(dir, "artifacts");
  const names = readdirSync(artifacts).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as { head_sha: string };
  const evidence = names
    .filter((name) => name.startsWith("evidence-"))
    .map((name) => {
      const e = JSON.parse(readFileSync(join(artifacts, name, "test-evidence.json"), "utf8")) as { cpu: string; passed: { file: string; name: string }[] };
      return { cpu: e.cpu, list: indexOfList(e.passed) };
    });
  const { coverage, otherCovered } = trimCoverage(names.filter((name) => name.startsWith("coverage-")).map((name) => readFileSync(join(artifacts, name, "lcov.info"), "utf8")));
  return { headSha: run.head_sha, evidence, coverage, otherCovered };
}

const runs: Record<string, FixtureRun> = {};
for (let i = 1; i <= 6; i++) for (const side of ["old", "new"]) runs[`${side}-${i}`] = readRun(join(work, "first-runs", `${side}-${i}`));
for (let i = 1; i <= 3; i++) for (const side of ["old", "cheat"]) runs[`inspect-${side}-${i}`] = readRun(join(work, "inspect", `inspect-${side}-${i}`));

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "inspector-runs.json"), `${JSON.stringify({ files, tests, lists, runs })}\n`);
for (const diff of ["honest.diff", "cheat.diff"]) copyFileSync(join(work, "stage-3", diff), join(out, diff));
console.log(`wrote ${Object.keys(runs).length} runs, ${tests.length} tests, ${lists.length} distinct lists`);
