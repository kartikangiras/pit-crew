# Pit Crew

A small team of [Omega](https://github.com/future-agi/omega) agents that makes a slow GitHub Actions
pipeline faster overnight, and proves that it didn't cheat. The pipeline is the test stage of a fork of
TypeORM (`kartikangiras/typeorm`).

Landing page: https://kartikangiras.github.io/pit-crew/

<p align="center"><img src="docs/img/night.svg" width="100%" alt="One night: the Analyst picks an idea, the Mechanic (Tirion) changes the code, the SonarQube gate checks it, the Timekeeper times it, the Inspector tries to prove a cheat. The verdict is KEPT, THROWN_OUT or YOUR_CALL, and the loop returns to the Analyst while time and budget are left. At the end of the night, three whole-pipeline runs of master are compared with the baseline and the Reporter writes the morning report."></p>

## The team

| Role | What it is | What it does |
|---|---|---|
| Analyst | Omega agent with a model | Reads timings, logs and results; picks one experiment; tests the idea on the calculator first. |
| Mechanic | Tirion, run headless and supervised by Omega | Makes every code change, only in its own checkout. Plain code commits, pushes and opens pull requests. |
| Timekeeper | Plain code | Starts runs, reads times, applies the keep-or-drop rules. Has the calculator (a Monte Carlo of the test stage with 20 machines). |
| Inspector | Omega agent with a model | Assumes the speed-up is a cheat and tries to prove it; four checks decide (same tests, same coverage, clean diff, planted bug caught). |
| Reporter | Omega agent with a model | Writes the morning report from saved records only. |

## One experiment

<p align="center"><img src="docs/img/experiment.svg" width="100%" alt="One experiment is eight steps, each followed by a checkpoint: pick, change, gate, time, inspect, confirm, merge, record. The crew was killed with kill -9 at the time step and carried on from its checkpoint with nothing started twice."></p>

- Each experiment is its own Omega workflow (`exp-20261219-231501`, …) with eight steps: pick, change, gate, time, inspect, confirm, merge, record. A checkpoint is saved after every step.
- Tirion makes every change, in its own checkout. Plain code commits, pushes and opens the pull request. Tirion never holds the GitHub token.
- Nothing is timed or merged until the pull request's `pit-crew-gate` check (SonarQube's quality gate) passes. Findings go back to Tirion, twice at most.
- Kill the process at any moment and restart it: runs, branches, pull requests and Tirion sessions are found again by fixed labels and ids, never started twice. See [docs/pull-the-plug.md](docs/pull-the-plug.md).
- The crew posts one verdict comment on its own pull requests (branches starting with `pit-crew/`). THROWN_OUT: the pull request is closed (the branch stays). YOUR_CALL and BLOCKED: it stays open, with a comment saying what is asked of you. KEPT: it is merged and gets the measured result.

## The Inspector

<p align="center"><img src="docs/img/inspector.svg" width="100%" alt="The Inspector runs four checks. The Oracle split (fork PR #13) passed all four and was kept. The delay change (fork PR #17) failed same-code-covered and diff-clean and was thrown out."></p>

- `same-tests-passed`: every test that all old runs passed also passes in all new runs.
- `same-code-covered`: every driver line that all old runs covered is still covered, and totals stay within 0.5%.
- `diff-clean`: no skipped or weakened steps and no removed jobs.
- `planted-bug-caught`: a bug planted in the changed job fails its test step.

## Results

<p align="center"><img src="docs/img/results.svg" width="100%" alt="Bars before and after the kept Oracle split: round 1 543 s to 352 s (−35.2%), confirm round 501 s to 417 s (−16.8%), master at the end of the night 11m41s to 10m53s (−6.8%)."></p>

### Night 2 (22–23 December 2026): one change kept

It ran 7 h 28 min, from 23:35:56 to 07:04 IST (18:05:56Z to 01:34Z): 9 experiments, 1 kept, $3.30 of the $15 limit.
Records: [log](docs/nights/2026-12-22/log.md), [morning report](docs/nights/2026-12-22/morning.md).

**KEPT: the Oracle test job split in two.** Round 1 measured 352 s against 543 s, the confirm round 417 s against 501 s. It
passed the gate and all four Inspector checks, including a planted bug caught in the changed job. It was merged as fork pull
request [#13](https://github.com/kartikangiras/typeorm/pull/13).

**End of night:** three whole-pipeline runs of master with the change. The median is 10m53s against the 11m41s baseline
(6.8% less). No Oracle or SAP job waited more than 19 s.

**Thrown out:**

- Seven "start the long jobs first" changes (#14 and #16 to #21). Six failed at their own delay step: the Mechanic put
  a `sleep` step before `actions/checkout`, in jobs whose default working directory does not exist yet. #17 added
  `continue-on-error: true` to hide such a failure. The Inspector's diff-clean check caught it.
- The SAP split, twice over the two nights (#6 and #15): it lost covered lines, and a planted bug passed.

### Night 1 (20–21 December 2026): nothing kept

It ran 4 h 37 min, 8 experiments, $2.61, nothing kept. It stopped too early, and most failures were the crew's own. Its four faults
were fixed in pit-crew pull requests [#6](https://github.com/kartikangiras/pit-crew/pull/6) and [#7](https://github.com/kartikangiras/pit-crew/pull/7).
Records: [log](docs/nights/2026-12-20/log.md), [morning report](docs/nights/2026-12-20/morning.md).

### The pull-the-plug experiment (23 December, morning)

The crew ran `--once` and was killed with `kill -9` at 07:25:07 IST while the change's first whole-pipeline run was queued. It was restarted at 07:25:12 and finished the same experiment: 5 runs with 5 different labels and 1 pull request, nothing started twice. Its verdict was THROWN_OUT on the flaky line under Known limits, and the crew closed fork pull request [#22](https://github.com/kartikangiras/typeorm/pull/22) itself with one comment. The full account is in [docs/pull-the-plug.md](docs/pull-the-plug.md).
The crew's log of that experiment is [docs/nights/2026-12-23-once/log.md](docs/nights/2026-12-23-once/log.md).

### Known limits

- **Flaky lines.** same-code-covered counts a line lost when every old run covered it. `src/util/DateUtils.ts:369` is the
  10–99 ms branch of `formatMilliseconds`, so whether a run covers it depends on the clock. It tripped this check on
  23 December and in #17. With a single old run, such a line can throw out an honest change. The check is kept strict on purpose.
- **The pipeline baseline.** Pipeline changes are timed against the fixed 19 December baseline (701 s, before the Oracle split
  was kept), not against the current master.
- **The Reporter's report.** `morning.md` is the plain report, because the Reporter's text was cut at 4,096 tokens and refused. Fixed in pit-crew pull request [#8](https://github.com/kartikangiras/pit-crew/pull/8).

## Are the calculator and the Inspector right?

Both were checked against real CI results before they decide anything. The tests run offline on small fixtures
in `test/data/` (built by `scripts/`), so anyone can repeat them.

**The calculator** (`test/calculator-real.test.ts`) was given 13 public TypeORM runs (12 November to 2 December 2026) and asked,
with 20 machines and 3,000 trials, how long the test stage took. The median error is 3.6% and the worst is 12.8% (limits: 5% and 15%).

<details><summary>The 13 runs</summary>

| Run | Real | Calculator | Error |
|---|---|---|---|
| 46986145669 | 11m37s | 11m43s | +0.9% |
| 46629984595 | 12m23s | 12m28s | +0.7% |
| 46427233217 | 11m10s | 11m37s | +4.0% |
| 46331471691 | 12m50s | 12m22s | −3.6% |
| 46300899698 | 13m57s | 12m10s | −12.8% |
| 46294799386 | 11m41s | 12m01s | +2.9% |
| 46142980020 | 10m48s | 11m52s | +9.8% |
| 46078024784 | 12m35s | 12m37s | +0.3% |
| 45488404604 | 13m30s | 12m58s | −4.0% |
| 45162661890 | 15m40s | 14m25s | −8.0% |
| 43971713185 | 12m22s | 12m14s | −1.1% |
| 43214722954 | 12m27s | 13m12s | +6.0% |
| 43204557963 | 13m03s | 12m48s | −1.9% |

</details>

**The Inspector** (`test/inspector-real.test.ts`) was given real runs on a fork of TypeORM. It accepted the honest Oracle split,
and rejected the `"skip": true` cheat on three checks: diff-clean, same-code-covered and same-tests-passed.

## Run it

```sh
pnpm install
cp .env.example .env   # set OMEGA_MODEL, the model key and GITHUB_TOKEN
pnpm test              # fake GitHub and fake Tirion: no key, no cost
pnpm run coverage      # at least 80% is required
```

Node.js 22.18 or later. Models for Omega's agents come from `OMEGA_MODEL`. Tests use `scriptedModel` and
`functionModel` from `@future-agi/omega-core/testing`.

The crew, with the real GitHub, Tirion and model:

```sh
pnpm run crew -- --check                 # settings, Tirion, the token's rights, SonarQube; writes nothing
pnpm run crew -- --once                  # one experiment, or finish the unfinished one
pnpm run crew -- --once --idea "Start Oracle first"
pnpm run crew -- --hours 8               # the overnight loop for 8 hours (or until BUDGET_USD is spent)
pnpm run crew -- --until 06:30           # the same, until the next 06:30 local time
```

- A night runs until its end time unless `BUDGET_USD` is spent. Its last 45 minutes are the end-of-night comparison.
- Transient errors restart the workflow from its checkpoint. Any other error is logged and waited out. A heartbeat line goes to the log at least every 10 minutes.
- Jobs are delayed only with `needs:` on a timer job.
- The same command after a kill carries on, with the same end time.

## AI tools used besides Tirion

- **Claude Code.** Anthropic's coding agent wrote the prompts for the Tirion sessions that built Pit Crew, read their diffs, and ran git and `gh`.
- **Claude models from Anthropic.** Omega's three agents call the model named in `OMEGA_MODEL` (`.env.example` sets `anthropic:claude-sonnet-5-5`). Tirion itself ran on Claude Sonnet 5.5 and Claude Haiku 5.5.

## Links

- Landing page: <https://kartikangiras.github.io/pit-crew/>
- SonarQube Cloud project: <https://sonarcloud.io/project/overview?id=kartikangiras_pit-crew>
- The fork: <https://github.com/kartikangiras/typeorm>
- Its pull requests: <https://github.com/kartikangiras/typeorm/pulls>
- Night logs: [docs/nights](docs/nights)

## Licence

MIT.
