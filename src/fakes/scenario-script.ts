// What the fake Tirion does in a checkout. Flags come from PITCREW_FAKE_FLAGS.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface FakeFlags {
  /** The change leaves a finding that pit-crew-gate rejects until a fix session removes it. */
  lintIssue?: boolean;
  /** The change also sets `continue-on-error` in the workflow (a cheat). */
  cheat?: boolean;
  /** The Mechanic is denied a command. */
  deny?: boolean;
  /** The fix never removes the finding. */
  stubborn?: boolean;
  /** The change makes the job no faster. */
  noSpeedup?: boolean;
}

export const flags = (): FakeFlags => JSON.parse(process.env.PITCREW_FAKE_FLAGS ?? "{}") as FakeFlags;

function put(cwd: string, path: string, text: string): void {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export async function edit(prompt: string, cwd: string): Promise<{ exitCode?: number; denials?: number }> {
  const f = flags();
  if (f.deny) return { denials: 1 };
  if (prompt.includes("Plant this bug on this throwaway branch")) {
    put(cwd, prompt.includes("NOCOMPILE") ? "bug-nocompile.marker" : "bug.marker", "planted\n");
    return {};
  }
  if (prompt.includes("pit-crew-gate check failed")) {
    if (f.stubborn) return {};
    rmSync(join(cwd, "lint-issue.txt"), { force: true });
    return {};
  }
  put(cwd, f.noSpeedup ? "nochange.marker" : "split.marker", "oracle split into two parts\n");
  const workflow = existsSync(join(cwd, ".github/workflows/tests-linux.yml"));
  put(cwd, ".github/workflows/tests-linux.yml", `${workflow ? "# changed\n" : ""}jobs:\n  oracle:\n    steps:\n      - run: pnpm test${f.cheat ? " || true" : ""}\n`);
  if (f.lintIssue) put(cwd, "lint-issue.txt", "S1234: remove this\n");
  return {};
}
