import { appendFileSync } from "node:fs";
import { Experiment } from "../experiment.ts";
import type { Ports } from "./harness.ts";

/**
 * Kills this process with SIGKILL at a named moment. A moment is `<step>/start`, `<step>/end`, or
 * `<step>/<method>#<n>/before|after` around a call that changes the outside world.
 * With `pointsFile` set it records the moments it passes instead, so a dry run can list them.
 */
export class KillSwitch {
  step = "none";
  private readonly counts = new Map<string, number>();
  private readonly target: string | undefined;
  private readonly pointsFile: string | undefined;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.target = env.PITCREW_KILL;
    this.pointsFile = env.PITCREW_POINTS;
  }

  point(name: string): void {
    if (this.pointsFile) appendFileSync(this.pointsFile, `${name}\n`);
    if (name === this.target) process.kill(process.pid, "SIGKILL");
  }

  /** Is this the moment `tirion-running:<session>` — Tirion has been started and is still working? */
  killsWhileTirionRuns(sessionId: string): boolean {
    return this.target === `tirion-running:${sessionId}`;
  }

  /** A call made by the end-of-night runs belongs to step `final`, whichever experiment step came last. */
  private stepOf(args: unknown[]): string {
    const first = args[0] as { label?: string } | undefined;
    return typeof first?.label === "string" && first.label.startsWith("night-") ? "final" : this.step;
  }

  private wrap<T extends object>(object: T, methods: readonly string[]): T {
    return new Proxy(object, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (!methods.includes(String(property))) return (value as (...a: unknown[]) => unknown).bind(target);
        return async (...args: unknown[]) => {
          const key = `${this.stepOf(args)}/${String(property)}`;
          const n = (this.counts.get(key) ?? 0) + 1;
          this.counts.set(key, n);
          this.point(`${key}#${n}/before`);
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          this.point(`${key}#${n}/after`);
          return result;
        };
      },
    });
  }

  instrument = (ports: Ports): Ports => ({
    gh: this.wrap(ports.gh, ["dispatch", "createPullRequest", "mergePullRequest"]),
    checkout: this.wrap(ports.checkout, ["prepareBranch", "commitAndPush"]),
    launcher: {
      launch: async (launch) => {
        const key = `${this.step}/launch`;
        const n = (this.counts.get(key) ?? 0) + 1;
        this.counts.set(key, n);
        this.point(`${key}#${n}/before`);
        const running = ports.launcher.launch(launch);
        if (this.killsWhileTirionRuns(launch.sessionId)) {
          await new Promise((resolve) => setTimeout(resolve, 400)); // Tirion is up and working; we die
          this.point(`tirion-running:${launch.sessionId}`);
        }
        const exit = await running;
        this.point(`${key}#${n}/after`);
        return exit;
      },
    },
  });
}

/** An experiment that tells the kill switch which step it is in. */
export class KillableExperiment extends Experiment {
  private readonly ks: KillSwitch;
  private readonly scope: (id: string) => string;

  /** `scope` puts a prefix before the step names of the later experiments of a night, so that each moment has its own name. */
  constructor(deps: ConstructorParameters<typeof Experiment>[0], ks: KillSwitch, scope: (id: string) => string = () => "") {
    super(deps);
    this.ks = ks;
    this.scope = scope;
  }

  override async step(name: string, id: string): Promise<string> {
    const at = `${this.scope(id)}${name}`;
    this.ks.step = at;
    this.ks.point(`${at}/start`);
    const result = await super.step(name, id);
    this.ks.point(`${at}/end`);
    return result;
  }
}
