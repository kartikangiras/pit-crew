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
- Stages 3 to 5 (the calculator and Inspector on real data, the real GitHub client and Tirion worker, the
  overnight loop and the morning report) come after the start.

## Licence

MIT.
