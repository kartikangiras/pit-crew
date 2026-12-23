# Pull the plug

`kill -9` the crew at any moment and start the same command again. It carries on from where it was: no GitHub run, branch,
commit, pull request, merge or Tirion session is done twice, and the night keeps the end time it began with.

Why this works:

- Every step of an experiment is a checkpoint of its own Omega workflow (`runs/<date>/experiments/<id>.checkpoint.json`,
  written to a temporary name and renamed). Each step first looks for what it may already have started: a branch, a pull
  request, a run with its label (`<id>/time-1/new-2`), a Tirion result file.
- Side effects are written down as intents before they happen (`runs/<date>/intents.json`).
- The overnight loop keeps its own state in `runs/<date>/night.json` (start, end time, experiments, why it stopped). The
  end-of-night comparison is saved in `final.json` and the report in `morning.md`, both written atomically.
- Tirion runs in its own process group with its output in files next to its result file
  (`runs/<date>/tirion/<session>.result.json.<launch>.stdout`), so killing the crew does not touch it. The restarted Mechanic
  launches the same session id: Tirion answers "runs in another Tirion process" (the Mechanic waits) or the finished result
  file is already there (the Mechanic reads it).

## Try it in two minutes, with the fakes (no keys, no network)

The fakes are a GitHub and a Tirion that keep their state in files, so they survive the kill like the real ones.

```sh
DEMO=$(mktemp -d)

# 1. A whole night, killed (SIGKILL) right after the first commit was pushed. Expect "Killed: 9" or exit code 137.
PITCREW_KILL='change/commitAndPush#1/after' node src/fakes/night-child.ts "$DEMO" '{}' 0

# 2. The same command again: it carries on and ends with "done 0 the Analyst has no more ideas".
node src/fakes/night-child.ts "$DEMO" '{}' 0

# 3. Look: nothing twice. Every line is one thing that happened in the fake GitHub; none repeats.
node -e 'const e=require(process.argv[1]).events;console.log(e.join("\n"));console.log("duplicates:",e.length-new Set(e).size)' "$DEMO/github.json"
cat "$DEMO"/runs/*/morning.md
```

Other moments to kill at: `PITCREW_KILL=time/dispatch#3/after`, `merge/mergePullRequest#1/after`, `night/loop`,
`final/dispatch#2/before`, `night/report/start`. Set `PITCREW_POINTS=$DEMO/points.txt` on a run to list every moment.
To kill while Tirion is working and see the restart wait for it, give the fake Tirion time and kill the crew then:

```sh
DEMO=$(mktemp -d)
PITCREW_KILL='tirion-running:exp-20261216-010000-change' node src/fakes/night-child.ts "$DEMO" '{}' 1500
node src/fakes/night-child.ts "$DEMO" '{}' 1500
```

All of this, for hundreds of moments and several kills in a row, is `pnpm run kill-test`.

## A real test: 23 December 2026, with `--once`

This was done for real, with the real GitHub, Tirion and models. The crew ran `pnpm run crew -- --once`, recorded with `script`
(`part1.rec` and `part2.rec`; not published). The experiment was `exp-20261223-071000`. Its crew log is
[nights/2026-12-23-once/log.md](nights/2026-12-23-once/log.md).

| Time (IST) | What happened |
|---|---|
| 07:25:05 | Before the kill: run 51222881641 (label `exp-20261223-071000/pipeline-1`) was queued. The `pipeline-old` run was completed. |
| 07:25:07 | `kill -9` on the crew (process 67096). The crew process was gone. |
| 07:25:12 | The same command again. It printed "finishing the unfinished experiment exp-20261223-071000". |
| 07:30:24 | Five minutes later there was still exactly one run with the label `pipeline-1`: run 51222881641, now in progress. The crew was running again (`node src/main.ts -- --once`). |
| 08:26 | The experiment ended THROWN_OUT. |

The timing round passed: median 673 s against the 701 s baseline. The Inspector's same-code-covered check then found that 1 of
147,929 driver lines was no longer covered (`src\util\DateUtils.ts:369`). The crew posted its verdict comment on fork pull request
[#22](https://github.com/kartikangiras/typeorm/pull/22) and closed it by itself.

Counted after the experiment ended (08:27:34): 5 runs labelled `exp-20261223-071000/*`, with 5 different labels (`pipeline-old`,
`pipeline-1`, `pipeline-2`, `pipeline-3`, `plant`), and 1 pull request for the branch `pit-crew/exp-20261223-071000`, with one
marked verdict comment. Nothing was started twice.

The THROWN_OUT verdict came from a line that depends on the clock; see "Known limits" in the [README](../README.md#results).

## On a real night

```sh
pnpm run crew -- --hours 8
```

Pull the plug when you like: `pkill -9 -f "node src/main.ts"` (or `kill -9 <pid>`; `pgrep -f "node src/main.ts"` finds it).
If Tirion is working, leave it, or kill it too. Then run exactly the same command:

```sh
pnpm run crew -- --hours 8
```

It prints `resume: night <date>, ends <the same end time>` and finishes the unfinished experiment first. To check that nothing
was done twice:

- `runs/<date>/log.md` is the timeline (a timestamp on every line); `log.jsonl` has the same events as JSON.
- On GitHub, Actions: each run title is `Tests - <label>` and every label appears once (a retry has `/retry-1`). The fork has
  one branch and one pull request per experiment, and one commit per Tirion session
  (`git log --all --grep "Tirion-Session: <session id>"` in `.work/fork`).
- `runs/<date>/tirion/` holds one `<session>.result.json` per session.

A permanent error (for example a 403 about the token's permissions) is logged and waited out for 15 minutes, again and again, until
the end time: fix the cause meanwhile and the night carries on from the checkpoint. If it is still there at the end, the night stops
with the message; run the same command and it resumes with its first end time (up to 12 hours after it). The re-measuring runs of
master (`night-<date>/remeasure-<n>`) are found again by their labels like every other run, and the comments on pull requests carry
a hidden marker, so a kill never repeats either.
