# Claims and Proof

Every behavior, security, performance, or compatibility claim in the docs needs a row here. If a claim has no proof, add the test or remove the claim.

| Claim | Where it appears | Test or check |
| :--- | :--- | :--- |
| A locked key defers a job before its handler runs | CHANGELOG (`G01`) | `tests/review-round2.test.ts` G01 |
| Passphrase rotation in one tab does not disrupt the leader | CHANGELOG (`G02`) | `tests/review-round2.test.ts` G02 |
| Locked or hung jobs do not starve healthy jobs | CHANGELOG (`G03`, `G04`) | `tests/review-round2.test.ts` G03, G04 |
| `skip` jobs waiting for a slot still run | CHANGELOG (`G05`) | `tests/review-round2.test.ts` G05 |
| Interrupted `catch_up` never repeats an occurrence | CHANGELOG (`G06`) | `tests/review-round2.test.ts` G06 |
| Closing a tab once does not dead-letter a job | CHANGELOG (`G17`), README `maxCrashRecoveries` | `tests/review-round2.test.ts` G17 |
| Jobs orphaned under a running leader are recovered | CHANGELOG (`G18`), README | `tests/review-round2.test.ts` G18 |
| Namespaces sharing one storage keep separate jobs, checkpoints and history | CHANGELOG (`G07`, `G08`), README `namespace` | `tests/review-round2.test.ts` G07, G08, "removing a job in one namespace" |
| Every namespace has its own default database | CHANGELOG (`G09`), README `storage` | `tests/review-round2.test.ts` G09 |
| v1 jobs, checkpoints and history survive the upgrade | CHANGELOG (`G10`) | `tests/review-round2.test.ts` G10, "upgrades a version", "adopts a v1 job"; `e2e/multi-tab-failover.spec.ts` "upgrades a v1 database" |
| v1 passphrase data still decrypts, and a first typo is recoverable | CHANGELOG (`G11`, `G12`) | `tests/review-round2.test.ts` G11, G12 |
| `stop()` cancels runs that are still starting | CHANGELOG (`G19`) | `tests/review-round2.test.ts` G19 |
| Timing changed mid-run is kept | CHANGELOG (`G21`) | `tests/review-round2.test.ts` G21 |
