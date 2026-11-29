# Phase 1-E: Bounded Live Document Acquisition Implementation Plan

> **For agentic workers:** Use the native in-session workflow and complete tasks in order. Use test-first changes; no independent implementation review or subagent review is in scope.

**Goal:** Acquire one bounded set of real OpenCode documentation pages, create a verified Markdown Bundle/ZIP, persist it privately through reserved storage, and expose it only through an authenticated download.

**Architecture:** Extend the existing Neon Function with fixed Phase 1-E routes and a coordinator that composes existing Postgres authorization/jobs, GuardedHttpProvider, crawl, Bundle, ZIP, and ReservedObjectStorage components. No arbitrary URL input or schema change is introduced.

**Tech Stack:** TypeScript, Node.js 24, Neon Functions, PostgreSQL, existing S3-compatible Neon Storage, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-29-neon-phase1-live-acquisition-design.md`

## Global Constraints

- Root URL is exactly `https://opencode.ai/docs/`; maximum five pages, depth two, one Job, one concurrent acquisition.
- Only same-origin HTTPS documents are eligible; `https://opencode.ai/robots.txt` is policy-only and is not a document.
- Do not execute JavaScript or use an LLM; reject authentication-dependent documents; do not expose public artifacts.
- Keep persistent authorization, reservation, budgets, Bundle contract, and existing private headers intact.
- Reserve HTTPS budget before every actual request, including robots, redirects, and failures.
- Use existing schema only; stop if schema changes or extra budget would be necessary.
- Failed, blocked, incomplete, or ambiguous operations are terminal and must not be retried or reissued.
- Existing object history and Phase 1-D fixture are immutable; use a new Phase 1-E key under `reserved-v1`.
- Node.js 24; no default-test external network calls. Deployment 5 at most once; additional spend is 0 USD.
- No master merge, automatic merge, public document text, daily sync, or follow-on task.

## Review Focus

- Consume-once authorization rejects a replay and a mismatched fixed scope before any provider request.
- Redirects to a different origin and robots-disallowed paths do not receive a follow-up request.
- HTTPS budget exhaustion prevents the next request, including a policy request.
- A reserved-but-uncommitted, missing, or mismatched artifact cannot be downloaded.
- Page-limit termination is represented as partial coverage rather than complete-site coverage.

---

## File Structure

- Modify `functions/scribephase1/index.ts`: fixed route allowlist, dependency wiring, safe coordinator responses, artifact retrieval binding.
- Add `src/phase1/live-acquisition.ts`: fixed constants and one-shot coordinator composing existing interfaces; no HTTP implementation duplication.
- Modify `src/phase1/guarded-http-provider.ts`: fixed robots policy fetch/evaluation and per-request persistent budget callback, including redirect requests.
- Modify `tests/neon-phase1.test.ts`: route/auth/dependency integration tests with injected fakes, and GuardedHttpProvider robots/request-budget tests (the repository's existing provider tests live in this file).
- Add `tests/live-acquisition.test.ts`: focused coordinator, robots/scope/budget, Job/artifact, and partial coverage tests.
- Modify `tests/guarded-http-provider.test.ts` (or the existing provider test file): robots policy and per-request budget boundary tests.
- Modify an existing provider/crawl test only if needed to pin a required boundary not exposed through the new coordinator; do not broaden production changes unnecessarily.

### Task 1: Fixed-scope acquisition coordinator and safety tests

**Files:**
- Create: `src/phase1/live-acquisition.ts`
- Modify: `src/phase1/guarded-http-provider.ts`
- Create: `tests/live-acquisition.test.ts`
- Test: `tests/neon-phase1.test.ts` (existing GuardedHttpProvider test file)
- Test/modify: `tests/neon-phase1.test.ts` only for the Function wiring in Task 2.

**Interfaces:**
- Export fixed constants for root `https://opencode.ai/docs/`, `pageLimit = 5`, `depth = 2`, policy URL `https://opencode.ai/robots.txt`, and a distinct `reserved-v1` artifact key.
- Export `createLiveAcquisition(options)` with injected `SqlExecutor`, guarded page provider, reserved storage adapter, and clock/UUID seams as needed for deterministic tests.
- Expose one `acquire(approvalToken: string)` operation and one `getCompletedArtifact()` operation; callers cannot supply URLs, limits, depth, Job IDs, or object keys.
- Return only allowlisted, non-secret acquisition metadata; never echo authorization tokens or fetched page bodies through the acquisition response.

- [ ] **Step 1: Add failing tests** for: fixed-scope request shape; consume-once rejection before provider calls; robots denial; out-of-scope redirect rejection; budget exhaustion before the next request; page-limit partial coverage; one durable Job; artifact is unavailable until Job complete, receipt committed, readback SHA matches, and Job identity matches. Add provider tests proving robots is fetched only at the fixed origin URL, disallowed paths are not requested, and budget is consumed before every HTTP request/redirect.
- [ ] **Step 2: Run focused tests** with Node.js 24: `node --test tests/live-acquisition.test.ts`; confirm expected failures.
- [ ] **Step 3: Implement the smallest coordinator** that calls existing authorization, budget, provider, crawl, Bundle, ZIP, Job, and ReservedObjectStorage interfaces; model robots as policy-only and exclude it from collected pages. Treat errors/unknown outcomes as terminal and do not retry.
- [ ] **Step 4: Run focused tests** and make all new coordinator tests pass without network access.

### Task 2: Function route and dependency wiring

**Files:**
- Modify: `functions/scribephase1/index.ts`
- Modify: `tests/neon-phase1.test.ts`
- Test: `tests/live-acquisition.test.ts`

**Interfaces:**
- Add only fixed `POST /pilot/opencode/acquire` and `GET /pilot/opencode/bundle.zip` routes (or equivalent fixed paths if existing conventions require).
- Add optional injected live-acquisition dependency to the Function factory for tests; production wiring must use the configured Postgres executor, GuardedHttpProvider, and ReservedObjectStorage.
- Require the existing bearer authentication for both routes. The acquire request body is empty/ignored or strictly empty; it must not accept a URL or scope.
- Download must return ZIP with `Content-Type: application/zip`, attachment disposition, and existing `Cache-Control: no-store`.

- [ ] **Step 1: Add failing integration tests** for unauthenticated access, invalid body/scope, one successful coordinator call, a second acquisition rejection, and download denial before a completed matching Job.
- [ ] **Step 2: Run the focused Function tests** and confirm expected failures.
- [ ] **Step 3: Add route allowlist, fixed dispatch, production dependency wiring, and response shaping** without changing fixture routes or the existing auth wrapper.
- [ ] **Step 4: Run focused tests**; verify there is no route or input path for arbitrary URL acquisition.

### Task 3: Full offline regression and release preflight

**Files:**
- Modify only tests/source required by failures in Tasks 1-2.

- [ ] **Step 1: Run `node --version`** and confirm Node.js 24.
- [ ] **Step 2: Run `npm ci`** only if dependencies/lockfile require a clean install; do not change dependency versions.
- [ ] **Step 3: Run `npm test`** and require the original 84 tests plus new tests to pass.
- [ ] **Step 4: Run `git diff --check`** and inspect the final diff, fixed route table, and tests; confirm no default test uses external network.
- [ ] **Step 5: Stop before deployment if any safety-critical test fails, if the target identity/counters differ from approved baseline, if Free/no-additional-spend cannot be established, or if policy review is unclear.**

### Task 4: Policy, OAuth preflight, Draft PR, and single Deployment 5

- [ ] **Step 1: Confirm exact branch/HEAD and create the approved feature branch without disturbing existing untracked owner files.**
- [ ] **Step 2: Use the approved OAuth CLI child-process environment (`NEON_API_KEY` removed; `XDG_CONFIG_HOME=$HOME/.config`); verify Free plan, target Project/Branch/Endpoint, active Deployment 4, existing environment variable names, private bucket, existing schema, and exact persistent counters. Never print or copy credentials.**
- [ ] **Step 3: Review `robots.txt`, applicable terms, and license for private reference use. Record policy outcome; if prohibited, restricted, or materially unclear, stop without issuing authorization or fetching documents.**
- [ ] **Step 4: Calculate worst-case invocation, HTTPS (maximum policy plus at most five page requests, bounded redirects), PUT, GET, and DB-row use against the approved remaining counters. Stop if any upper bound does not fit.**
- [ ] **Step 5: Create the Draft PR using the repository template and record the exact tested HEAD.**
- [ ] **Step 6: Build Node.js 24 prebuilt entrypoint/ZIP from that HEAD; verify ZIP CRC, SHA-256, route allowlist, no arbitrary URL surface, consume-once gate, and preserved environment names.**
- [ ] **Step 7: Deploy exactly once as Deployment 5 with `--no-bundle` and no environment override; any failure consumes the deployment allowance and must not be retried.**

### Task 5: One authorized live acquisition and artifact validation

- [ ] **Step 1: Confirm Deployment 5 is completed and perform one authenticated Health request.**
- [ ] **Step 2: Re-read persistent counters and verify the approved worst-case budget still fits; otherwise stop before authorization issuance.**
- [ ] **Step 3: Inspect robots policy and fixed terms/license conclusions are recorded. If still allowed, issue one short-lived Postgres approval bound exactly to the root, five pages, and depth two; do not expose token value in logs or evidence.**
- [ ] **Step 4: Invoke the fixed acquisition route exactly once. Never retry after timeout, ambiguous response, failure, partial result, or lost connection.**
- [ ] **Step 5: Verify Job identity/state, pages and statuses, source URLs, robots decisions, actual coverage/partial status, HTTP request count, Markdown conversion, object reservation, committed receipt, artifact identity, and persistent counter deltas.**
- [ ] **Step 6: Perform one authenticated ZIP GET. Validate ZIP CRC, SHA-256 against committed receipt, internal `SHA256SUMS`, manifest/source identities, required Bundle files, and representative heading/table/link/code conversions.**
- [ ] **Step 7: Record only approved metadata and hashes in Issue #3 and the Draft PR; leave document text private; mark owner browser download `NOT_VERIFIED` unless actually confirmed. Stop at Human Owner Checkpoint.**

## Execution Notes

Run the plan natively in this session. Do not start independent review, merge, deployment retry, follow-on task, or public publication. If a task exposes a need for schema change, extra budget, broader scope, or an unapproved external action, stop and report the blocker rather than adapting around it.
