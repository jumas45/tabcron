# AGENTS.md

Rules for any coding agent working in this repo. Work is not done until these rules are met.

## 1. Project Commands

Run everything before considering a task done:

```bash
npm audit && npm run typecheck && npm test && npm run build && npm run demo:build && npm run examples:build && npm run test:e2e
```

- Unit and integration tests: `npm test`
- Browser tests (Chromium, Firefox, WebKit): `npm run test:e2e`
- Demo console: `npm run demo:dev`
- Examples studio: `npm run examples:dev`

If a command cannot run in your environment, say so in the final report. Never report a check as passed if you did not run it.

## 2. Before You Write Code

- State the requirement in one or two sentences, and list your assumptions.
- List what must always stay true (invariants). Example: "a scheduled occurrence never runs in two tabs."
- List how the change could fail, using the checklist in section 3.
- If a requirement is ambiguous and a wrong guess affects stored data, security, or the public API, stop and ask.

## 3. Failure Checklist

For every change that touches state, I/O, or concurrency, answer each question. Each one gets a test, or a one-line reason why it does not apply.

- **Interrupted:** What if the tab or process dies halfway through? What is left behind?
- **Repeated:** What if this is called twice, retried, or run again on every page load?
- **Concurrent:** What if two tabs, workers, or instances do this at the same time?
- **Stale:** What if the data changed between reading it and acting on it?
- **Slow:** What if one item takes 100 times longer than normal? What does it block?
- **Cancelled:** After stop, cancel, or timeout, is the work really stopped? Can it still write?
- **Dependency failure:** What if storage, network, or an API fails at each step? Does a failure after success cause a repeat?
- **Restarted:** Does state in memory match stored state after a reload? What if a key or credential is missing or wrong?
- **Isolated:** Can one namespace, user, or tenant read or change another's data? Check stored data as well as locks and caches.
- **Boundaries:** Empty, zero, negative, very large, and malformed input.

## 4. Test-Driven Development (TDD) - Mandatory Workflow

TDD is not optional on this project. Follow strict red-green-refactor for every logic change unless it is a named exception.

### The Cycle

1. **RED** - Write a failing test first that describes the desired behavior.
2. **GREEN** - Write the minimum code needed to make the test pass.
3. **REFACTOR** - Clean up with the safety net of passing tests, then rerun the full suite.

### Rules

- One behavior per test.
- Tests must fail for the right reason before implementation.
- Test the behavior the requirement promises, over more than one cycle where the code loops, schedules, or retries.
- Do not modify a test to make it pass unless the test itself was wrong. If it was wrong, say why in the final report.
- Do not delete, skip, weaken, or comment out a failing test to unblock progress.
- A bug fix needs a test for the whole class of bug. Search the codebase for the same pattern and list what you found.
- When a test uses a mock or fake (such as `FakeLockManager` or `fake-indexeddb`), state what the real browser API does differently. Cover critical paths in the Playwright tests.
- Run the full test suite before considering a task done.
- No commit should introduce new code without a corresponding test.

### Named Exceptions

These are exempt from writing the test first. All other rules in this file still apply.

- Throwaway spikes or prototypes explicitly marked as such
- Pure config, docs, or formatting changes with no logic change
- Generated code from a trusted deterministic generator
- Emergency hotfixes, followed immediately by a regression test

### When Asked to Add a Feature

Always respond in this order:

1. State the requirement, invariants, and failure checklist answers.
2. Propose or write the tests first and show them.
3. Show the red test result before implementation.
4. Implement.
5. Refactor.
6. Give the final report in section 8.

## 5. Documentation You Must Maintain as You Work

Treat docs as part of "done," not an afterthought:

- `docs/` holds developer docs. Keep `docs/BUILD.md` in sync when the build, run, or release steps change.
- `docs/adr/` holds Architecture Decision Records. When you make a significant or hard-to-reverse decision, write a new ADR as part of that change.
  - Copy `docs/adr/0000-template.md` to the next numbered ADR file.
  - Fill it in, set `Status: Accepted`, and add a row to the index table in `docs/adr/README.md`.
  - To reverse a past decision, write a new ADR that supersedes the old one instead of rewriting it.
  - Skip ADRs for trivial, easily reversed changes.
- `CHANGELOG.md` records user-visible changes. Every user-visible change gets a one-line entry under `## [Unreleased]` in Keep a Changelog style.

## 6. Every Documented Claim Needs Proof

- Every claim about behavior, security, performance, or compatibility in `README.md`, `CHANGELOG.md`, or `docs/` must have a test or CI check that proves it.
- Keep the mapping in `docs/CLAIMS.md`, with the columns: claim, where it appears, test or check. Create the file if it does not exist.
- If a claim has no proof, add the test or remove the claim.
- README code samples must run in CI against the built package, installed the way a user would install it.
- A changelog entry that says a bug is fixed must name the regression test in `docs/CLAIMS.md`.
- Do not use "production-ready", "enterprise-grade", "secure", "guaranteed", or "zero-downtime" without a matching row in `docs/CLAIMS.md`.

## 7. Independent Review

- The session that wrote the code must not be the only reviewer.
- Before merge, a fresh session or different agent reviews the diff with this instruction:
  "Assume this code is broken. Use the requirement and the failure checklist to find how. Prove each finding with a failing test. Do not read the author's summary first."
- The author fixes each confirmed finding, or a human accepts it in writing.
- A human approves changes to encryption, key handling, data deletion, IndexedDB schema, locking, the public API, CI config, and this file.

## 8. Definition of Done

Finish with this report. "Tests pass" alone is not enough.

- Commands run, with their actual results
- Failure checklist: each item with its test name or the reason it does not apply
- Docs, ADR, and changelog updates made
- Claims added or changed, each with its proof
- What was not tested or could not be verified
- Known risks and assumptions
