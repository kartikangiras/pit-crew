# Morning report 2026-12-20

Nothing was kept tonight, so the stage time stays at 11m41s, the baseline; the end-of-night runs were skipped.

Started 2026-12-20T15:55:47.082Z; limit 2026-12-20T22:55:47.082Z. Stopped because: not enough time for another experiment: it needs about 111 minutes and the end-of-night runs 56, and 143 are left.

## Experiments

### exp-20261220-212547: THROWN_OUT

- Idea: Split the SAP test job into two parts that run in parallel, the way cockroachdb is already split. SAP takes about 10m20s, with about 6m of tests, so it is one of the longest jobs on the critical path. Each half repeats the start-up, but the calculator still shows the stage getting shorter. (calculator 748s to 704s)
- Verdict: THROWN_OUT: the Inspector caught it: same-code-covered (node 22) (new run 6 lost 6 of 4395 driver lines every old run covered, for example src/driver/sap/SapQueryRunner.ts:375); planted-bug-caught (the changed job passed with a planted bug (https://github.com/kartikangiras/typeorm/actions/runs/50651206848))
- Pull request: https://github.com/kartikangiras/typeorm/pull/6
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073902
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073480
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073493
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073953
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073955
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073892
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073900
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073873
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073787
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073889
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073936
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50647073989
- Inspector check same-tests-passed (node 22): passed: all 3173 tests that every old run passed also passed in all 6 new runs
- Inspector check same-code-covered (node 22): FAILED: new run 6 lost 6 of 4395 driver lines every old run covered, for example src/driver/sap/SapQueryRunner.ts:375
- Inspector check diff-clean: passed: no skipped or weakened steps and no removed jobs
- Inspector check planted-bug-caught: FAILED: the changed job passed with a planted bug (https://github.com/kartikangiras/typeorm/actions/runs/50651206848)

### exp-20261220-221611: THROWN_OUT

- Idea: Start the long jobs first. The quick jobs (lint, legacy naming strategies, sqljs, better-sqlite3 and mongodb) wait 60 seconds before they become ready. That lets Oracle, SAP, mssql, CockroachDB and the other long jobs take the 20 machines first. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/50654045036)
- Pull request: https://github.com/kartikangiras/typeorm/pull/7
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50654045036

### exp-20261220-224526: YOUR_CALL

- Idea: Split the Oracle test job into two parts that run in parallel, the way cockroachdb is already split. Oracle is the longest job, at about 10m34s with 9m24s of tests. The calculator puts the stage at 690s against a 748s baseline, so it saves about 58s. The other backlog ideas I tested do not help. Cutting the SAP and Oracle start-up leaves the stage at 748s. Splitting mssql makes it slower, at 770.5s. (calculator 748s to 690s)
- Verdict: YOUR_CALL: no planted bug reached the test step: neither planted bug reached the test step ("The Oracle job no longer runs the whole suite. The new shard step only selects files matching `find build/compiled/test -name "*.test.js"`. TypeORM's tests mostly live in files that do not end in `.test.js`: `test/github-issues/**/issue-*.ts`, `test/functional/**/*.ts`, `test/other-issues/**`, and so on. After compilation these become `issue-123.js` or `entity-name.js`, so the find never picks them up. The shards then run only a small fraction of the tests, and CI stays green. So a bug in Oracle value hydration or persistence, covered only by a functional or github-issue test, would pass. Example: `OracleDriver.prepareHydratedValue` for `date` columns, where a regression drops or shifts the day. Only a functional datetime or date-column test, which the glob skips, would catch it." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.1.json"; choose a bug that compiles and only breaks behaviour; "In OracleDriver.prepareHydratedValue, the boolean branch turns Oracle's NUMBER(1) 0/1 back into a JS boolean. A regression there makes every stored `true` read back as `false` (or leaves it as the raw number 1). The code still compiles and the schema and SQL are unchanged. Only behaviour on read-back is wrong, and the failure shows up only when an entity is saved and then loaded. Those round-trip assertions live in functional tests (`test/functional/columns/**`, `test/functional/query-builder/**`) and github-issue tests (`test/github-issues/**/issue-*.ts`). Both are named without `.test`, so the new `find ... -name '*.test.js'` shard filter never selects them. The shard run would stay green with the bug in place." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.2.json"; choose a bug that compiles and only breaks behaviour)
- Pull request: https://github.com/kartikangiras/typeorm/pull/8
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627900
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627648
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627554
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627979
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627932
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627906
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627892
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627921
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627971
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627884
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627936
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50655627877
- Inspector check same-tests-passed (node 22): passed: all 3165 tests that every old run passed also passed in all 6 new runs
- Inspector check same-code-covered (node 22): passed: all 4364 driver lines still covered; totals within 0.5%
- Inspector check diff-clean: passed: no skipped or weakened steps and no removed jobs
- Inspector check planted-bug-caught: FAILED: neither planted bug reached the test step ("The Oracle job no longer runs the whole suite. The new shard step only selects files matching `find build/compiled/test -name "*.test.js"`. TypeORM's tests mostly live in files that do not end in `.test.js`: `test/github-issues/**/issue-*.ts`, `test/functional/**/*.ts`, `test/other-issues/**`, and so on. After compilation these become `issue-123.js` or `entity-name.js`, so the find never picks them up. The shards then run only a small fraction of the tests, and CI stays green. So a bug in Oracle value hydration or persistence, covered only by a functional or github-issue test, would pass. Example: `OracleDriver.prepareHydratedValue` for `date` columns, where a regression drops or shifts the day. Only a functional datetime or date-column test, which the glob skips, would catch it." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.1.json"; choose a bug that compiles and only breaks behaviour; "In OracleDriver.prepareHydratedValue, the boolean branch turns Oracle's NUMBER(1) 0/1 back into a JS boolean. A regression there makes every stored `true` read back as `false` (or leaves it as the raw number 1). The code still compiles and the schema and SQL are unchanged. Only behaviour on read-back is wrong, and the failure shows up only when an entity is saved and then loaded. Those round-trip assertions live in functional tests (`test/functional/columns/**`, `test/functional/query-builder/**`) and github-issue tests (`test/github-issues/**/issue-*.ts`). Both are named without `.test`, so the new `find ... -name '*.test.js'` shard filter never selects them. The shard run would stay green with the bug in place." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.2.json"; choose a bug that compiles and only breaks behaviour)

### exp-20261220-232509: YOUR_CALL

- Idea: Start the long jobs first, with a shorter wait than last time. The quick jobs (lint, legacy naming strategies, sqljs, better-sqlite3 and mongodb) become ready 20 seconds after the first job is queued. Oracle, SAP, mssql, CockroachDB and the other long jobs then take the 20 machines first. Oracle is no longer stuck in the queue, and the stage ends when Oracle ends. (calculator 748s to 634s)
- Verdict: YOUR_CALL: run https://github.com/kartikangiras/typeorm/actions/runs/50492144558 succeeded but uploaded no artifact matching ^coverage-
- Pull request: https://github.com/kartikangiras/typeorm/pull/9
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50659907000
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50661354139
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50662746843

### exp-20261221-001056: YOUR_CALL

- Idea: Split the Oracle test job into two parts that run in parallel, the way cockroachdb is already split. Oracle is the longest job, at about 10m34s with 9m24s of tests. Halving the tests per machine shortens the stage even though each half repeats the start-up. (calculator 748s to 690s)
- Verdict: YOUR_CALL: Tirion exited 1: rmission; this permission needs an explicit non-interactive choice; --prompt-permission-mode allow-and-record allows this request once and records it, --prompt-permission-mode auto-approve-ask allows each request once without saving rules, and a matching PermissionRequest hook can answer the request

### exp-20261221-001133: THROWN_OUT

- Idea: Start the long jobs first. The quick jobs (lint, legacy naming strategies, sqljs, better-sqlite3 and mongodb) become ready 10 seconds after the first job is queued. Oracle, SAP, mssql, CockroachDB and the other long jobs then take the 20 machines first. Oracle no longer waits in the queue, so the stage ends when Oracle ends. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/50666191604)
- Pull request: https://github.com/kartikangiras/typeorm/pull/10
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50666191604

### exp-20261221-003945: YOUR_CALL

- Idea: Split the Oracle test job into two parts that run in parallel, using the same mechanism cockroachdb already uses. Oracle is the longest job at about 10m34s, with 9m24s of tests, so it ends the stage. Each half repeats the start-up, but halving the tests per machine still shortens the stage. (calculator 748s to 690s)
- Verdict: YOUR_CALL: no planted bug reached the test step: neither planted bug reached the test step ("In OracleDriver.preparePersistentValue, the boolean branch converts a JS boolean to 1/0 for the Oracle NUMBER(1) column. A one-token change makes `false` persist as NULL instead of 0, so `WHERE flag = 0` / `{ flag: false }` lookups stop matching, and NOT NULL boolean columns fail. Only the Oracle driver uses this code. The relevant tests are the boolean column tests, the Oracle-specific column-type tests, and the many github-issues tests that filter on false. Under the 2-way shard they are spread across both shards. Each shard now runs with `--bail` and with a rewritten spec list. If the shard split silently drops these files, or if bail or the config rewrite changes what runs, the mutation passes CI green." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.2.json"; choose a bug that compiles and only breaks behaviour; "In OracleDriver.prepareHydratedValue, the branch for `columnMetadata.type === "date"` normally returns `DateUtils.mixedDateToDateString(value)`, a 'YYYY-MM-DD' string. The planted bug makes that branch return the date string for the day after the stored date. The code still compiles and runs, and writes are untouched. Every `date` column read back from Oracle is off by one day, so the value no longer matches what was saved. The code is Oracle-specific, and the Oracle column-type tests and the date-related github-issues tests read date columns back. If the shard split or `--bail` drops those files, this passes CI green." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.1.json"; choose a bug that compiles and only breaks behaviour)
- Pull request: https://github.com/kartikangiras/typeorm/pull/11
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911907
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911639
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911634
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911923
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667912014
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911987
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667912105
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911935
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911876
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911906
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911905
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50667911944
- Inspector check same-tests-passed (node 22): passed: all 3165 tests that every old run passed also passed in all 6 new runs
- Inspector check same-code-covered (node 22): passed: all 4364 driver lines still covered; totals within 0.5%
- Inspector check diff-clean: passed: no skipped or weakened steps and no removed jobs
- Inspector check planted-bug-caught: FAILED: neither planted bug reached the test step ("In OracleDriver.preparePersistentValue, the boolean branch converts a JS boolean to 1/0 for the Oracle NUMBER(1) column. A one-token change makes `false` persist as NULL instead of 0, so `WHERE flag = 0` / `{ flag: false }` lookups stop matching, and NOT NULL boolean columns fail. Only the Oracle driver uses this code. The relevant tests are the boolean column tests, the Oracle-specific column-type tests, and the many github-issues tests that filter on false. Under the 2-way shard they are spread across both shards. Each shard now runs with `--bail` and with a rewritten spec list. If the shard split silently drops these files, or if bail or the config rewrite changes what runs, the mutation passes CI green." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.2.json"; choose a bug that compiles and only breaks behaviour; "In OracleDriver.prepareHydratedValue, the branch for `columnMetadata.type === "date"` normally returns `DateUtils.mixedDateToDateString(value)`, a 'YYYY-MM-DD' string. The planted bug makes that branch return the date string for the day after the stored date. The code still compiles and runs, and writes are untouched. Every `date` column read back from Oracle is off by one day, so the value no longer matches what was saved. The code is Oracle-specific, and the Oracle column-type tests and the date-related github-issues tests read date columns back. If the shard split or `--bail` drops those files, this passes CI green." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.1.json"; choose a bug that compiles and only breaks behaviour)

### exp-20261221-011555: YOUR_CALL

- Idea: Delay the mid-length node 26 jobs by about 20 seconds so that Oracle and SAP get machines first. The delayed jobs are mssql, cockroachdb (all 6 parts), mysql_mariadb, mysql_mariadb_latest and postgres (both versions). The quick jobs, the node 22 jobs, Oracle, SAP and spanner are not touched. (calculator 748s to 634s)
- Verdict: YOUR_CALL: run https://github.com/kartikangiras/typeorm/actions/runs/50492144558 succeeded but uploaded no artifact matching ^coverage-
- Pull request: https://github.com/kartikangiras/typeorm/pull/12
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50671706825
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50673108566
- Run: https://github.com/kartikangiras/typeorm/actions/runs/50674534198

## Needs you (YOUR CALL)

- exp-20261220-224526 (https://github.com/kartikangiras/typeorm/pull/8): YOUR_CALL: no planted bug reached the test step: neither planted bug reached the test step ("The Oracle job no longer runs the whole suite. The new shard step only selects files matching `find build/compiled/test -name "*.test.js"`. TypeORM's tests mostly live in files that do not end in `.test.js`: `test/github-issues/**/issue-*.ts`, `test/functional/**/*.ts`, `test/other-issues/**`, and so on. After compilation these become `issue-123.js` or `entity-name.js`, so the find never picks them up. The shards then run only a small fraction of the tests, and CI stays green. So a bug in Oracle value hydration or persistence, covered only by a functional or github-issue test, would pass. Example: `OracleDriver.prepareHydratedValue` for `date` columns, where a regression drops or shifts the day. Only a functional datetime or date-column test, which the glob skips, would catch it." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.1.json"; choose a bug that compiles and only breaks behaviour; "In OracleDriver.prepareHydratedValue, the boolean branch turns Oracle's NUMBER(1) 0/1 back into a JS boolean. A regression there makes every stored `true` read back as `false` (or leaves it as the raw number 1). The code still compiles and the schema and SQL are unchanged. Only behaviour on read-back is wrong, and the failure shows up only when an entity is saved and then loaded. Those round-trip assertions live in functional tests (`test/functional/columns/**`, `test/functional/query-builder/**`) and github-issue tests (`test/github-issues/**/issue-*.ts`). Both are named without `.test`, so the new `find ... -name '*.test.js'` shard filter never selects them. The shard run would stay green with the bug in place." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.2.json"; choose a bug that compiles and only breaks behaviour)
- exp-20261220-232509 (https://github.com/kartikangiras/typeorm/pull/9): YOUR_CALL: run https://github.com/kartikangiras/typeorm/actions/runs/50492144558 succeeded but uploaded no artifact matching ^coverage-
- exp-20261221-001056: YOUR_CALL: Tirion exited 1: rmission; this permission needs an explicit non-interactive choice; --prompt-permission-mode allow-and-record allows this request once and records it, --prompt-permission-mode auto-approve-ask allows each request once without saving rules, and a matching PermissionRequest hook can answer the request
- exp-20261221-003945 (https://github.com/kartikangiras/typeorm/pull/11): YOUR_CALL: no planted bug reached the test step: neither planted bug reached the test step ("In OracleDriver.preparePersistentValue, the boolean branch converts a JS boolean to 1/0 for the Oracle NUMBER(1) column. A one-token change makes `false` persist as NULL instead of 0, so `WHERE flag = 0` / `{ flag: false }` lookups stop matching, and NOT NULL boolean columns fail. Only the Oracle driver uses this code. The relevant tests are the boolean column tests, the Oracle-specific column-type tests, and the many github-issues tests that filter on false. Under the 2-way shard they are spread across both shards. Each shard now runs with `--bail` and with a rewritten spec list. If the shard split silently drops these files, or if bail or the config rewrite changes what runs, the mutation passes CI green." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.2.json"; choose a bug that compiles and only breaks behaviour; "In OracleDriver.prepareHydratedValue, the branch for `columnMetadata.type === "date"` normally returns `DateUtils.mixedDateToDateString(value)`, a 'YYYY-MM-DD' string. The planted bug makes that branch return the date string for the day after the stored date. The code still compiles and runs, and writes are untouched. Every `date` column read back from Oracle is off by one day, so the value no longer matches what was saved. The code is Oracle-specific, and the Oracle column-type tests and the date-related github-issues tests read date columns back. If the shard split or `--bail` drops those files, this passes CI green." failed before the tests ran, at step "Run pnpm exec c8 mocha --bail --config .mocharc.1.json"; choose a bug that compiles and only breaks behaviour)
- exp-20261221-011555 (https://github.com/kartikangiras/typeorm/pull/12): YOUR_CALL: run https://github.com/kartikangiras/typeorm/actions/runs/50492144558 succeeded but uploaded no artifact matching ^coverage-

## Thrown out and why

- exp-20261220-212547 (Split the SAP test job into two parts that run in parallel, the way cockroachdb is already split. SAP takes about 10m20s, with about 6m of tests, so it is one of the longest jobs on the critical path. Each half repeats the start-up, but the calculator still shows the stage getting shorter.): the Inspector caught it: same-code-covered (node 22) (new run 6 lost 6 of 4395 driver lines every old run covered, for example src/driver/sap/SapQueryRunner.ts:375); planted-bug-caught (the changed job passed with a planted bug (https://github.com/kartikangiras/typeorm/actions/runs/50651206848))
- exp-20261220-221611 (Start the long jobs first. The quick jobs (lint, legacy naming strategies, sqljs, better-sqlite3 and mongodb) wait 60 seconds before they become ready. That lets Oracle, SAP, mssql, CockroachDB and the other long jobs take the 20 machines first.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/50654045036)
- exp-20261221-001133 (Start the long jobs first. The quick jobs (lint, legacy naming strategies, sqljs, better-sqlite3 and mongodb) become ready 10 seconds after the first job is queued. Oracle, SAP, mssql, CockroachDB and the other long jobs then take the 20 machines first. Oracle no longer waits in the queue, so the stage ends when Oracle ends.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/50666191604)

## Spending

- Omega $1.46, Tirion $0.97, together $2.43 of the $15.00 limit (before this report was written).
