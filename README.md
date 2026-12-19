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

Each experiment is its own Omega workflow (`exp-001`, …): pick, change, gate, time, inspect, confirm,
merge, record, with a checkpoint after every step. Kill the process at any moment and restart it: runs,
branches, pull requests and Tirion sessions are found again by fixed labels and ids, never started twice.

## Run it

```sh
pnpm install
cp .env.example .env   # set OMEGA_MODEL, the model key and GITHUB_TOKEN
pnpm test              # fake GitHub and fake Tirion: no key, no cost
pnpm run coverage      # at least 80% is required
```

Node.js 22.18 or later. Models for Omega's agents come from `OMEGA_MODEL`. Tests use `scriptedModel` and
`functionModel` from `@future-agi/omega-core/testing`.

## How this was built

- Claude was used for planning; Tirion wrote the code.
- Stages 1 and 2 (the experiment workflow against fakes, the kill test) were written locally on
  16 December 2026, before the start, with the organisers' permission.
  Link to the organisers' message: _TODO: add link_.
- Stage 3 (the calculator and Inspector on real data) was built on Saturday 19 December 2026, after the start.
  Its checks are below.
- Stages 4 and 5 (the real GitHub client and Tirion worker, the overnight loop and the morning report) come
  after the start.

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
