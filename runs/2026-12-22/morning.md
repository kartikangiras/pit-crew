# Morning report 2026-12-22

Stage time: 11m41s before, 10m53s after.

Started 2026-12-22T18:05:56.342Z; limit 2026-12-23T03:05:56.342Z. Stopped because: not enough time for another experiment: it needs about 92 minutes and the end-of-night runs 49, and 130 are left.

End of night: no long job waited and the median beats the baseline; 3 of 3 runs usable, median 10m53s against 11m41s.
Longest wait of an Oracle or SAP job: 19s (limit 25s).
- https://github.com/kartikangiras/typeorm/actions/runs/51213177038 success
- https://github.com/kartikangiras/typeorm/actions/runs/51215152665 success
- https://github.com/kartikangiras/typeorm/actions/runs/51217425213 success

## Experiments

### exp-20261222-233556: KEPT

- Idea: Split the Oracle test job into two parts that run in parallel, copying the way cockroachdb is already split. Oracle is the longest job at about 10m34s, with 9m24s of tests, so it ends the stage. Halving the tests per machine still shortens the stage even though each half repeats the start-up. The calculator puts the stage at 690s against a 748s baseline. The other options I tested do not help: no start-up cut for SAP, no 10% cut to CockroachDB, and the mssql split was already shown to be slower. Splitting Oracle and SAP together would reach 634s, but the SAP split was thrown out. (calculator 748s to 690s)
- Verdict: KEPT: gate, inspection and both rounds passed
- Pull request: https://github.com/kartikangiras/typeorm/pull/13
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872172
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131871818
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131871726
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131871930
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872728
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872158
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131873144
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872040
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872415
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872188
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131873693
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51131872537
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764394
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764589
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764697
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764556
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764148
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764634
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764614
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764519
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764276
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764656
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764643
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51136764878
- Inspector check same-tests-passed (node 22): passed: all 3165 tests that every old run passed also passed in all 6 new runs
- Inspector check same-code-covered (node 22): passed: all 4364 driver lines still covered; totals within 0.5%
- Inspector check diff-clean: passed: no skipped or weakened steps and no removed jobs
- Inspector check planted-bug-caught: passed: the changed job failed in its test step on the bug (https://github.com/kartikangiras/typeorm/actions/runs/51135722317)
- Inspector check same-tests-passed (node 26): passed: all 3165 tests that every old run passed also passed in all 6 new runs
- Inspector check same-code-covered (node 26): passed: all 4364 driver lines still covered; totals within 0.5%

### exp-20261223-001648: THROWN_OUT

- Idea: Delay the mid-length node 26 jobs by 20 seconds so that the long jobs (SAP, spanner, node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51146730123; job "tests-linux (26) / mysql_mariadb" failed outside the tests, at step "Run sleep 20")
- Pull request: https://github.com/kartikangiras/typeorm/pull/14
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51140698635
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51146730123

### exp-20261223-005936: THROWN_OUT

- Idea: Split the SAP test job into two parts that run in parallel, using the same sharding mechanism that Oracle's kept split uses. SAP is now the longest job at about 10m25s, and about 6m of that is tests. With a 4-minute start-up that each part repeats, the calculator still puts the stage at 700.5s against a 748s baseline, which saves about 47s. (calculator 748s to 701s)
- Verdict: THROWN_OUT: the Inspector caught it: same-code-covered (node 22) (new run 5 lost 6 of 4395 driver lines every old run covered, for example src/driver/sap/SapQueryRunner.ts:375); planted-bug-caught (the changed job passed with a planted bug (https://github.com/kartikangiras/typeorm/actions/runs/51153621763))
- Pull request: https://github.com/kartikangiras/typeorm/pull/15
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210144
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150209630
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150209889
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150209868
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210430
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210113
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150209864
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150209916
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210105
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210178
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210066
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51150210260
- Inspector check same-tests-passed (node 22): passed: all 3173 tests that every old run passed also passed in all 6 new runs
- Inspector check same-code-covered (node 22): FAILED: new run 5 lost 6 of 4395 driver lines every old run covered, for example src/driver/sap/SapQueryRunner.ts:375
- Inspector check diff-clean: passed: no skipped or weakened steps and no removed jobs
- Inspector check planted-bug-caught: FAILED: the changed job passed with a planted bug (https://github.com/kartikangiras/typeorm/actions/runs/51153621763)

### exp-20261223-012922: THROWN_OUT

- Idea: Delay the six node 26 CockroachDB parts by 20 seconds so that the longer jobs get machines first. This time only CockroachDB is delayed. The earlier attempt also delayed mysql_mariadb, postgres and mssql, and its sleep step failed in the mysql_mariadb job. (calculator 748s to 689s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51161427837; job "tests-linux (26) / cockroachdb (3)" failed outside the tests, at step "Delay start")
- Pull request: https://github.com/kartikangiras/typeorm/pull/16
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51156306607
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51161427837

### exp-20261223-021054: THROWN_OUT

- Idea: Delay the mid-length node 26 jobs by 20 seconds so that the longest jobs (SAP, spanner and the node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26. The calculator puts the stage at 634s against a 748s baseline, which saves about 114s. (calculator 748s to 634s)
- Verdict: THROWN_OUT: the Inspector caught it: same-code-covered (new run 1 lost 5 of 147934 driver lines every old run covered, for example src/schema-builder/RdbmsSchemaBuilder.ts:1243; new run 2 lost 1 of 147934 driver lines every old run covered, for example src\util\DateUtils.ts:369); diff-clean (added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true)
- Pull request: https://github.com/kartikangiras/typeorm/pull/17
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51167889353
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51170738105
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51173201313
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51175802084
- Inspector check same-tests-passed: passed: all 79195 tests that every old run passed also passed in all 3 new runs
- Inspector check same-code-covered: FAILED: new run 1 lost 5 of 147934 driver lines every old run covered, for example src/schema-builder/RdbmsSchemaBuilder.ts:1243; new run 2 lost 1 of 147934 driver lines every old run covered, for example src\util\DateUtils.ts:369
- Inspector check diff-clean: FAILED: added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true
- Inspector check planted-bug-caught: passed: the changed job failed in its test step on the bug (https://github.com/kartikangiras/typeorm/actions/runs/51180486447)

### exp-20261223-034208: THROWN_OUT

- Idea: Delay the mid-length node 26 jobs by 20 seconds so that the longest jobs (SAP, spanner and the node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26. The calculator puts the stage at 634s against a 748s baseline, which saves about 114s. Delaying only the postgres, mysql and mssql jobs gives 693s, and delaying only cockroachdb gives 689s, so all of them need the delay. Splitting spanner (769.5s), mysql_mariadb (760s) or mssql (770.5s) makes the stage slower. Cutting SAP's start-up or scaling cockroachdb down by 20% leaves it at 748s. Splitting sap helps (703.6s), but the Inspector threw it out twice. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51189127590; job "tests-linux (26) / mssql" failed outside the tests, at step "Delay start")
- Pull request: https://github.com/kartikangiras/typeorm/pull/18
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51183803805
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51189127590

### exp-20261223-042508: THROWN_OUT

- Idea: Delay the mid-length node 26 jobs (mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest, both postgres versions) by 20 seconds. The longest jobs (SAP, spanner, the node 22 jobs) then take machines first. The calculator puts the stage at 634s against a 748s baseline, which saves about 114s. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51196964580; job "tests-linux (26) / mysql_mariadb_latest" failed outside the tests, at step "Delay start")
- Pull request: https://github.com/kartikangiras/typeorm/pull/19
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51192153846
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51196964580

### exp-20261223-050450: THROWN_OUT

- Idea: Delay the quick and mid-length node 22 jobs by 20 seconds, so Oracle, SAP, spanner and the node 26 jobs get machines first. The delayed jobs are lint, tests-legacy-naming-strategies, and the node 22 mysql_mariadb, mysql_mariadb_latest, both postgres versions, mssql, better-sqlite3, sqljs and mongodb. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51204067015; job "tests-linux (22) / mysql_mariadb_latest" failed outside the tests, at step "Delay start")
- Pull request: https://github.com/kartikangiras/typeorm/pull/20
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51199479468
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51204067015

### exp-20261223-054453: THROWN_OUT

- Idea: Delay the mid-length node 26 jobs by 10 seconds so that the longest jobs (SAP, spanner and the node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26. (calculator 748s to 634s)
- Verdict: THROWN_OUT: round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51210879537; job "tests-linux (26) / mssql" failed outside the tests, at step "Delay start")
- Pull request: https://github.com/kartikangiras/typeorm/pull/21
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51206476901
- Run: https://github.com/kartikangiras/typeorm/actions/runs/51210879537

## Needs you (YOUR CALL)

Nothing needs you.

## Thrown out and why

- exp-20261223-001648 (Delay the mid-length node 26 jobs by 20 seconds so that the long jobs (SAP, spanner, node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51146730123; job "tests-linux (26) / mysql_mariadb" failed outside the tests, at step "Run sleep 20")
- exp-20261223-005936 (Split the SAP test job into two parts that run in parallel, using the same sharding mechanism that Oracle's kept split uses. SAP is now the longest job at about 10m25s, and about 6m of that is tests. With a 4-minute start-up that each part repeats, the calculator still puts the stage at 700.5s against a 748s baseline, which saves about 47s.): the Inspector caught it: same-code-covered (node 22) (new run 5 lost 6 of 4395 driver lines every old run covered, for example src/driver/sap/SapQueryRunner.ts:375); planted-bug-caught (the changed job passed with a planted bug (https://github.com/kartikangiras/typeorm/actions/runs/51153621763))
- exp-20261223-012922 (Delay the six node 26 CockroachDB parts by 20 seconds so that the longer jobs get machines first. This time only CockroachDB is delayed. The earlier attempt also delayed mysql_mariadb, postgres and mssql, and its sleep step failed in the mysql_mariadb job.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51161427837; job "tests-linux (26) / cockroachdb (3)" failed outside the tests, at step "Delay start")
- exp-20261223-021054 (Delay the mid-length node 26 jobs by 20 seconds so that the longest jobs (SAP, spanner and the node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26. The calculator puts the stage at 634s against a 748s baseline, which saves about 114s.): the Inspector caught it: same-code-covered (new run 1 lost 5 of 147934 driver lines every old run covered, for example src/schema-builder/RdbmsSchemaBuilder.ts:1243; new run 2 lost 1 of 147934 driver lines every old run covered, for example src\util\DateUtils.ts:369); diff-clean (added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true; added continue-on-error: continue-on-error: true)
- exp-20261223-034208 (Delay the mid-length node 26 jobs by 20 seconds so that the longest jobs (SAP, spanner and the node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26. The calculator puts the stage at 634s against a 748s baseline, which saves about 114s. Delaying only the postgres, mysql and mssql jobs gives 693s, and delaying only cockroachdb gives 689s, so all of them need the delay. Splitting spanner (769.5s), mysql_mariadb (760s) or mssql (770.5s) makes the stage slower. Cutting SAP's start-up or scaling cockroachdb down by 20% leaves it at 748s. Splitting sap helps (703.6s), but the Inspector threw it out twice.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51189127590; job "tests-linux (26) / mssql" failed outside the tests, at step "Delay start")
- exp-20261223-042508 (Delay the mid-length node 26 jobs (mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest, both postgres versions) by 20 seconds. The longest jobs (SAP, spanner, the node 22 jobs) then take machines first. The calculator puts the stage at 634s against a 748s baseline, which saves about 114s.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51196964580; job "tests-linux (26) / mysql_mariadb_latest" failed outside the tests, at step "Delay start")
- exp-20261223-050450 (Delay the quick and mid-length node 22 jobs by 20 seconds, so Oracle, SAP, spanner and the node 26 jobs get machines first. The delayed jobs are lint, tests-legacy-naming-strategies, and the node 22 mysql_mariadb, mysql_mariadb_latest, both postgres versions, mssql, better-sqlite3, sqljs and mongodb.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51204067015; job "tests-linux (22) / mysql_mariadb_latest" failed outside the tests, at step "Delay start")
- exp-20261223-054453 (Delay the mid-length node 26 jobs by 10 seconds so that the longest jobs (SAP, spanner and the node 22 jobs) take machines first. The delayed jobs are mssql, all 6 cockroachdb parts, mysql_mariadb, mysql_mariadb_latest and both postgres versions, all on node 26.): round 1: whole-pipeline run 1 gave no good result (https://github.com/kartikangiras/typeorm/actions/runs/51210879537; job "tests-linux (26) / mssql" failed outside the tests, at step "Delay start")

## Spending

- Omega $2.17, Tirion $0.96, together $3.13 of the $15.00 limit (before this report was written).
