# Pit Crew

A small team of [Omega](https://github.com/future-agi/omega) agents that makes a slow GitHub Actions
pipeline faster overnight, and proves that it didn't cheat. The pipeline is the test stage of a fork of
TypeORM (`kartikangiras/typeorm`).

## The team

| Role | What it is | What it does |
|---|---|---|
| Analyst | Omega agent with a model | Reads timings, logs and results; picks one experiment; tests the idea on the calculator first. |
| Mechanic | Tirion, run headless and supervised by Omega | Makes every code change, only in its own checkout. Plain code commits, pushes and opens pull requests. |
| Timekeeper | Plain code | Starts runs, reads times, applies the keep-or-drop rules. Has the calculator (a Monte Carlo of the test stage with 20 machines). |
| Inspector | Omega agent with a model | Assumes the speed-up is a cheat and tries to prove it; four checks decide (same tests, same coverage, clean diff, planted bug caught). |
| Reporter | Omega agent with a model | Writes the morning report from saved records only. |

Each experiment is its own Omega workflow (`exp-20261219-231501`, …): pick, change, gate, time, inspect, confirm,
merge, record, with a checkpoint after every step. Kill the process at any moment and restart it: runs,
branches, pull requests and Tirion sessions are found again by fixed labels and ids, never started twice
(see [docs/pull-the-plug.md](docs/pull-the-plug.md)).

```mermaid
flowchart TB
  subgraph team [The team]
    Analyst["Analyst<br/>Omega agent"]
    Mechanic["Mechanic<br/>Tirion"]
    Timekeeper["Timekeeper<br/>plain code"]
    Inspector["Inspector<br/>Omega agent"]
    Reporter["Reporter<br/>Omega agent"]
  end
  subgraph experiment [One experiment: a workflow with a checkpoint after every step]
    pick["pick"] --> change["change"] --> gate["gate"] --> time["time"] --> inspect["inspect"] --> confirm["confirm"] --> merge["merge"] --> record["record"]
  end
  Analyst -. picks the idea .-> pick
  Mechanic -. edits the code .-> change
  Mechanic -. fixes what the gate finds .-> gate
  Timekeeper -. times the runs .-> time
  Inspector -. tries to prove a cheat .-> inspect
  Timekeeper -. second Node version .-> confirm
  record --> loop{{"time and budget left?"}}
  loop -- yes --> pick
  loop -- no --> night["end of night: 3 whole-pipeline runs of master against the baseline"]
  night --> Reporter --> morning["runs/date/morning.md"]
```

## Results

### Night 2 (22–23 December 2026): one change kept

It ran 7 h 28 min, from 23:35:56 to 07:04 IST (18:05:56Z to 01:34Z): 9 experiments, 1 kept, $3.30 of the $15 limit.
Records: [log](docs/nights/2026-12-22/log.md), [morning report](docs/nights/2026-12-22/morning.md).

**KEPT: the Oracle test job split in two.** Round 1 measured 352 s against 543 s, the confirm round 417 s against 501 s. It
passed the gate and all four Inspector checks, including a planted bug caught in the changed job. It was merged as fork pull
request [#13](https://github.com/kartikangiras/typeorm/pull/13).

**End of night:** three whole-pipeline runs of master with the change. The median is 10m53s against the 11m41s baseline
(6.8% less). No Oracle or SAP job waited more than 19 s.

**Thrown out:**

- Seven "start the long jobs first" changes (#14 and #16 to #21). Six of them failed at their own delay step: the Mechanic put
  a `sleep` step before `actions/checkout`, in jobs whose default working directory does not exist yet, so the step itself
  failed. #17 added `continue-on-error: true` to hide such a failure. The Inspector's diff-clean check caught it.
- The SAP split, twice over the two nights (#6 and #15): it lost covered lines, and a planted bug passed.

### Night 1 (20–21 December 2026): nothing kept

It ran 21:25 to 02:02 IST, 4 h 37 min, $2.61, 8 experiments, nothing kept. It stopped too early, and most of its failures
were the crew's own. It showed four faults in the crew, fixed in pit-crew pull requests [#6](https://github.com/kartikangiras/pit-crew/pull/6) and [#7](https://github.com/kartikangiras/pit-crew/pull/7):

- A caught planted bug was misread because of TypeORM's `all-passed` job.
- Pipeline changes were inspected against expired artifacts.
- The time estimates were about twice the real times, so the night stopped with 2 h 23 min left.
- Nothing made a night run its full length; now it always does, with a heartbeat line in the log at least every 10 minutes.

Records: [log](docs/nights/2026-12-20/log.md), [morning report](docs/nights/2026-12-20/morning.md).

### The pull-the-plug experiment (23 December, morning)

The crew ran `--once` and was killed with `kill -9` at 07:25:07 IST while the change's first whole-pipeline run was queued. It was restarted at 07:25:12 and finished the same experiment: 5 runs with 5 different labels and 1 pull request, nothing started twice. Its verdict was THROWN_OUT on the flaky line under Known limits, and the crew closed fork pull request [#22](https://github.com/kartikangiras/typeorm/pull/22) itself with one comment. The full account is in [docs/pull-the-plug.md](docs/pull-the-plug.md).
The crew's log of that experiment is [docs/nights/2026-12-23-once/log.md](docs/nights/2026-12-23-once/log.md).

### Known limits

- **Flaky lines.** same-code-covered counts a line lost when every old run covered it. `src/util/DateUtils.ts:369` is the
  10–99 ms branch of `formatMilliseconds`, so whether a run covers it depends on the clock. It tripped this check on
  23 December, and also in #17 on 22–23 December. With a single old run, such a line can throw out an honest change. The check
  is kept strict on purpose.
- **The pipeline baseline.** Pipeline changes are timed against the fixed 19 December baseline (701 s, before the Oracle split
  was kept), not against the current master.
- **The Reporter's report.** On both nights the Reporter's text was cut part-way, so the report check refused it and `morning.md` is the plain report, written by plain code from the same facts. Omega's Anthropic provider capped the answer at 4,096 tokens whatever the crew asked for. This is fixed in pit-crew pull request [#8](https://github.com/kartikangiras/pit-crew/pull/8), after the second night.

## Links

- SonarQube Cloud project: <https://sonarcloud.io/project/overview?id=kartikangiras_pit-crew>
- The fork: <https://github.com/kartikangiras/typeorm>
- Its pull requests: <https://github.com/kartikangiras/typeorm/pulls>
- Night logs: [docs/nights](docs/nights)

## How a change is made and merged

Tirion makes every change, and only Tirion: the Mechanic starts it headless, in its own checkout of the fork, with a fixed
session id, and never lets it commit, push or hold the GitHub token. Plain code commits the result to a branch, pushes it and
opens a pull request. Nothing merges until the pull request's `pit-crew-gate` check, which is SonarQube's quality gate,
passes; findings go back to Tirion to fix (twice at most). After the gate the change is timed on GitHub's machines, the
Inspector tries to prove it a cheat, and only a change that passes all of that is merged.

Details that the first real night (20-21 December 2026) settled:

- Every task Tirion gets starts with the same ground rules (edit tools only, no commands, read with the file tools). If its
  permission policy refuses a request anyway, the same session is resumed once with a note saying so; a second refusal is final.
- TypeORM's `all-passed` job only repeats the other jobs' results, so it does not make a run "no result" while another job of
  the run failed. When a run is no result, the message names the job and the step that made it so.
- A pipeline change is inspected against a fresh whole-pipeline run of master (`<id>/pipeline-old`), because GitHub deletes
  the baseline runs' coverage artifacts after a day. Its timing is still judged against the baseline median.
- A dispatched run gets 6 minutes to show up in the run list, then the list is read fresh once more before the run is
  dispatched again, so one label never has two runs.
- If the Reporter's report is refused, the refused text is kept as `runs/<date>/morning.refused.md` with the reasons, and the
  plain report is written.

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

The overnight loop finishes any unfinished experiment first, then runs experiments one after another, and never ends before
the end time from `--hours` or `--until` unless `BUDGET_USD` is reached. The last 45 minutes are kept for the end-of-night
comparison: an experiment starts only if its estimate fits before them. When none fits (or the Analyst has no more ideas) the
comparison starts at once: three whole-pipeline runs of master against the baseline. With nothing kept they only re-measure
master, and the report says so without claiming a gain. The time left after it goes to more runs of master
(`night-<date>/remeasure-<n>`), one at a time, each started only if it can finish before the end. When the spending limit is
reached no new experiment starts; the one in flight finishes, the comparison runs and the night ends.
A transient error (connection, 5xx, rate limit, Tirion's exit 75) restarts the workflow from its checkpoint, three times
quickly; any other error, such as a 403 about the token's permissions, is logged and waited out for 15 minutes, again and
again, until the end time. A heartbeat line (what the crew is doing, time left, spending) goes to `log.md` and `log.jsonl` at
least every 10 minutes. The Reporter writes `runs/<date>/morning.md`, with when the night began, ended and how long it ran, the
re-measuring runs and their median, and the heartbeat count. The same command after a kill carries on, with the same end time.

The crew looks after its own pull requests on the fork (branches starting with `pit-crew/`): once there is a verdict it posts
one comment (marked `<!-- pit-crew:<id>:verdict -->`, so a restart never posts twice). A THROWN_OUT pull request is then closed
(the branch stays); YOUR_CALL and BLOCKED stay open with a comment saying what is asked of you; KEPT gets the measured result.

A job is delayed only by making it depend (`needs:`) on a short timer job; a `sleep`, `Start-Sleep` or `timeout` inside a test
job holds its machine for the whole wait, so the diff check rejects it right after the change, before the gate, and sends it to
the Mechanic as a finding. The Analyst sets `delayVia: "needs"` for a delay, and the calculator then counts the delayed jobs as
holding no machine and adds one timer job.

## Are the calculator and the Inspector right?

Both were checked against real CI results before they decide anything. The tests run offline on small fixtures
in `test/data/` (built by `scripts/`), so anyone can repeat them.

**The calculator** (`test/calculator-real.test.ts`) was given each of 13 public TypeORM test runs (12 November
to 2 December 2026) and asked, with 20 machines and 3,000 trials, how long the test stage took:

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

The median error is 3.6% and the worst is 12.8% (limits: 5% and 15%). The calculator also sees `lint` and
`tests-legacy-naming-strategies`, which share the same machines. Run 46300899698 is close to a coin toss at
3,000 trials (12.8% or 15.4% depending on job order; 13.4% with 30,000), so treat the worst case as about 13%.

**The Inspector** (`test/inspector-real.test.ts`) was given real runs on a fork of TypeORM:

- *Honest change.* Oracle split in two parts, 6 runs a side, 3,165 tests each. Accepted. `same-tests-passed`:
  "all 3165 tests that every old run passed also passed in all 6 new runs". `same-code-covered`: "all 4364
  driver lines still covered; totals within 0.5%". `diff-clean`: "no skipped or weakened steps and no removed
  jobs".
- *Cheat.* `"skip": true` on the sqljs entry of `ormconfig.sample.json`; all three CI runs were green.
  Rejected, twice over. `diff-clean`: "added "skip": true: "skip": true,". `same-code-covered`, on its own:
  "new run 1 lost 260 of 439 driver lines every old run covered, for example src/driver/sqljs/SqljsDriver.ts:31
  … new run 1 covers 37799 lines, old median 58217: more than 0.5% fewer". `same-tests-passed` also fails:
  "new run 1 passed 3158 of the 3165 tests every old run passed; 7 missing".

## Licence

MIT.
