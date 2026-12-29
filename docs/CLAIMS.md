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
| No known vulnerabilities in dependencies | README badge | `.github/workflows/ci.yml` "npm audit" |

Minimum browser versions in the README come from published support tables. No test covers them.
