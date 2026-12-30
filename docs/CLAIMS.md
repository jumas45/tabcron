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
| Databases from earlier versions are replaced | CHANGELOG | `tests/review-round2.test.ts` "replaces a database left by an earlier development version" |
| `stop()` cancels runs that are still starting | CHANGELOG (`G19`) | `tests/review-round2.test.ts` G19 |
| Timing changed mid-run is kept | CHANGELOG (`G21`) | `tests/review-round2.test.ts` G21 |
| A passphrase or supplied key never moves to disk unasked | CHANGELOG (`G13`), README Security Model | `tests/review-round2.test.ts` G13, "does not move a caller-supplied key to disk" |
| A supplied key is used for new writes | CHANGELOG (`G14`) | `tests/review-round2.test.ts` G14 |
| Unlocking an old key does not block new writes | CHANGELOG (`G15`) | `tests/review-round2.test.ts` G15 |
| Rotation never destroys an existing key | CHANGELOG (`G16`), README `rotateKey` | `tests/review-round2.test.ts` G16, "refuses to reuse a device key id" |
| Each event is delivered once | CHANGELOG (`G20`) | `tests/review-round2.test.ts` G20, "delivers separate events" |
| README samples work against the installed package | README | `scripts/check-readme.mjs` "Quick Start" |
| Exactly one tab runs the scheduler, and a waiting tab takes over when it closes | README Core Capabilities | `e2e/multi-tab-failover.spec.ts` "elects exactly one leader tab", "automatically promotes the standby tab" |
| At most `maxConcurrentJobs` run at once, and slow jobs do not stall others | README Core Capabilities | `tests/review-round2.test.ts` "never exceeds maxConcurrentJobs"; `tests/review-findings.test.ts` F01 |
| A timed-out handler cannot overlap its retry or write checkpoints | README Core Capabilities | `tests/review-findings.test.ts` F08, F09, F10 |
| `skip`, `run_once` and `catch_up` policies, time zones | README Core Capabilities | `tests/schedule.test.ts` "skips missed runs", "runs once and advances", "catches up missed occurrences", "IANA timezone" |
| `addJob()` on reload keeps status and timing | README Core Capabilities | `tests/review-findings.test.ts` F07 |
| Payloads and checkpoints are encrypted at rest as native binary | README Security Model | `e2e/multi-tab-failover.spec.ts` "encrypts payloads and checkpoints at rest" |
| Fresh IV per write, and tampering is detected | README Security Model | `tests/crypto.test.ts` "fresh 12-byte random IV", "ciphertext is tampered with" |
| Generated keys cannot be exported | README Security Model | `tests/crypto.test.ts` "generates a non-extractable" |
| Wrong passphrases are rejected, and reloads never fall back to a disk key | README Security Model | `tests/review-findings.test.ts` F16, F18 |
| Passphrase keys are never written to IndexedDB | README Security Model, use case 01 | `tests/crypto-rotation.test.ts` "without persisting the key to IndexedDB" |
| Old data stays readable after rotation | README Security Model, use case 03 | `e2e/multi-tab-failover.spec.ts` "rotates AES-256-GCM encryption keys live" |
| PBKDF2 uses 600,000 iterations for new vaults | README Security Model | `tests/worker-client.test.ts` "OWASP 600k" |
| Retry backoff is capped and jittered | README Core Capabilities | `tests/p0-scheduler-hardening.test.ts` "caps exponential retry backoff" |
| Exhausted jobs reach `onDeadLetter` | README Core Capabilities | `tests/observability-resilience.test.ts` "invokes onDeadLetter" |
| Quota errors prune history and retry the write | README Core Capabilities | `tests/observability-resilience.test.ts` "recovers from QuotaExceededError"; `tests/review-findings.test.ts` F23 |
| Wake-ups after sleep are reported, slow jobs are not | README Core Capabilities | `tests/observability-resilience.test.ts` "emits scheduler:woke"; `tests/review-findings.test.ts` F22 |
| Standby tabs receive the leader's events | README Core Capabilities | `e2e/multi-tab-failover.spec.ts` "streams live job completion events to standby tabs" |
| `removeJob` deletes job, checkpoint and history together | README methods | `tests/p0-locks-storage.test.ts` "deletes all associated run history" |
| Works in Chromium, Firefox and WebKit | README Browser Support | `playwright.config.ts` "firefox", "webkit" |
| Retries keep the occurrence they belong to, for every misfire policy | CHANGELOG (`H01`, `H02`, `H03`) | `tests/review-round2.test.ts` H01, H02, H03, H04 |
| Names containing a colon never share locks or keys | CHANGELOG (`H05`, `H06`) | `tests/review-round2.test.ts` H05, H06 |
| `triggerJob()` never resolves without running the job because it was locked or busy | CHANGELOG (`H07`) | `tests/review-round2.test.ts` H07, "rejects a manual trigger while the key is locked" |
| Stopping and restarting is safe | CHANGELOG (`F02`, `F04`, `F11`) | `tests/review-findings.test.ts` F02, F04, F11 |
| A due job runs once even if two engines saw it | CHANGELOG (`F03`) | `tests/review-findings.test.ts` F03 |
| Engines ignore jobs of other namespaces | CHANGELOG (`F05`, `F06`) | `tests/review-findings.test.ts` F05, F06 |
| `catch_up` failures respect backoff | CHANGELOG (`F12`) | `tests/review-findings.test.ts` F12 |
| A history write error does not repeat a finished job | CHANGELOG (`F13`) | `tests/review-findings.test.ts` F13 |
| Crash loops end, and paused jobs stay paused after a crash | CHANGELOG (`F14`, `F15`) | `tests/review-findings.test.ts` F14, F15 |
| Locked jobs wait, and rotation reaches other tabs | CHANGELOG (`F17`, `F19`) | `tests/review-findings.test.ts` F17, F19 |
| Triggering a failed job runs it once | CHANGELOG (`F21`) | `tests/review-findings.test.ts` F21 |
| A storage error at promotion does not stop scheduling | CHANGELOG (`F24`) | `tests/review-findings.test.ts` F24 |
| Very long timeouts work, and long triggers do not hit the RPC timeout | CHANGELOG (`F25`, `F26`) | `tests/review-findings.test.ts` F25, F26 |
| Stopping during start-up never leaks leadership | CHANGELOG (`J01`, `J02`, `J03`) | `tests/review-round3.test.ts` J01, J02, J03; `e2e/multi-tab-failover.spec.ts` "releases the leader lock when stopped in the same turn" |
| A stopped engine leaves jobs alone, and the next start scans at once | CHANGELOG (`J04`, `J06`, `J16`) | `tests/review-round3.test.ts` J04, J06, J16 |
| Interrupted runs repeat, finished ones do not | CHANGELOG (`J05`, `J18`), README Writing Handlers | `tests/review-round3.test.ts` J05, J18, J20 |
| Key changes are atomic and serialized across tabs | CHANGELOG (`J07`, `J08`, `J09`, `J23`) | `tests/review-round3.test.ts` J07, J08, J09, J23; `tests/review-gemini.test.ts` "F-G07", "F-G08", "F-G09" |
| Supplied keys are never replaced, and locked checkpoints defer the job | CHANGELOG (`J12`, `J15`) | `tests/review-round3.test.ts` J12, J15 |
| Quota recovery stays inside its namespace | CHANGELOG (`J10`) | `tests/review-round3.test.ts` J10 |
| Manual runs never reschedule a paused or failed job | CHANGELOG (`J11`, `J14`, `J17`) | `tests/review-round3.test.ts` J11, J14, J17 |
| Records without a namespace belong to `default` | CHANGELOG (`J13`) | `tests/review-round3.test.ts` J13 |
| `dispose()` saves state and cannot cause overlap | CHANGELOG (`J19`, `J21`) | `tests/review-round3.test.ts` J19, J21, J22 |
| The job lock is held until the run's state is saved, and another tab never sees a clean stop as a crash | CHANGELOG (`J28`) | `tests/review-gemini-2.test.ts` "R1a", "R1b"; `tests/review-round3.test.ts` J28 |
| A failure just before `stop()` still counts | CHANGELOG | `tests/review-gemini-2.test.ts` "R5" |
| Device keys never share an ID with another key, and key state is read as one | CHANGELOG (`J26`, `J27`) | `tests/review-gemini-2.test.ts` "R3a", "R3b", "R3c", "R4"; `tests/review-round3.test.ts` J26, J27 |
| `dispose()` leaves nothing running | CHANGELOG (`J24`, `J25`) | `tests/review-gemini-2.test.ts` "R2"; `tests/review-round3.test.ts` J24, J25 |
| A job can be started again as soon as its stopped or timed-out run is over | ADR 0014 | `tests/review-gemini-3.test.ts` "B1a", "B1b", "B1c" |
| The live demo's health check finds missed, repeated, overlapping, dropped and stuck runs | CHANGELOG, use case 02 | `tests/live-demo.test.ts` "finds a missed run", "completed twice", "two runs at the same time", "nobody picked up", "stuck as running" |
| The live demo survives closed tabs and network loss | CHANGELOG, use case 02 | `e2e/live-demo.spec.ts` "keeps running healthily while tabs close and the network drops" |
| The Release workflow refuses existing or older versions, undated or empty notes, and branches other than `main` | BUILD | `tests/release.test.ts` "release checks"; `tests/release-workflow.test.mjs` "release script" |
| The Release workflow publishes only after the full CI passes | BUILD | `tests/release-workflow.test.mjs` "release workflow" |
| The Release workflow stores no npm token, and a prerelease does not become `latest` | BUILD | `tests/release-workflow.test.mjs` "stores no npm token", "keeps a prerelease away from the latest tag" |
| Only the npm job can sign in to npm, and it runs no project or dependency code | ADR 0015 | `tests/release-workflow.test.mjs` "lets only the npm job sign in" |
| Re-running a failed npm job succeeds if npm already has the package | BUILD | `tests/release-workflow.test.mjs` "succeeds on a re-run" |
| No known vulnerabilities in dependencies | README badge | `.github/workflows/ci.yml` "npm audit" |

Minimum browser versions in the README come from published support tables. No test covers them.
