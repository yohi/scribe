# Phase 1-E: Fixed-Commit GitHub Document Acquisition Implementation Plan

> **For agentic workers:** Use the native in-session workflow and complete tasks in order. Use test-first changes; no independent implementation review or subagent review is in scope.

**Goal:** Acquire the fixed OpenCode GitHub LICENSE and up to five MDX documents, verify a license-inclusive Bundle/ZIP, store it privately, and validate authenticated download.

**Architecture:** Add a GitHub-only provider/coordinator and fixed-identity Postgres approval/Job adapters without changing the OpenCode Web provider or schema. Reuse the pinned HTTPS transport, Bundle/ZIP, reserved storage, and Function authentication/download.

**Tech Stack:** TypeScript, Node.js 24, Neon Functions, PostgreSQL, existing S3-compatible Neon Storage, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-29-neon-phase1-live-acquisition-design.md`

## Global Constraints

- Repository `anomalyco/opencode`, commit `1564bd56ea7e733e98f5a017aa9eb63d92e9f472`; exactly five named MDX files plus root `LICENSE`.
- Fixed HTTPS host `raw.githubusercontent.com`; redirects, retry, link following, APIs, search, branch resolution, and clone are prohibited.
- GitHub authorization binds the provider, repository, commit, file set, LICENSE, limit, Job, and artifact identity; Web authorization is not reusable.
- Preserve Web scope, schema, old fixture/history, approved budgets, private bucket, and no-store Bearer download.
- License must be obtained and verified before any document request; MDX and embedded instructions remain inert.
- Node.js 24; no external network in tests; Deployment 5 at most once; additional spend $0.
- No master merge, public content, new PR, independent review, or subsequent task.

## Review Focus

- Scope/path/commit variations and Web-token reuse are rejected before any request.
- Redirects and non-200/partial/oversized responses stop without retry or follow-up.
- Persistent or local HTTPS-budget exhaustion stops before DNS/network access.
- Missing/invalid LICENSE prevents document requests and artifact publication.
- MDX JSX/imports and instructions are not executed; unsupported syntax is retained or warned.
- Uncommitted, mismatched, wrong-Job, or wrong-artifact receipts cannot be downloaded.

---

## File Structure

- Add `src/phase1/github-document-provider.ts`: exact file constants, fixed URL validation, inert MDX conversion/warnings, bounded sequential fetch, license-first gate, metadata and hashes.
- Add `src/phase1/github-live-acquisition.ts`: distinct one-shot Job/artifact identity, GitHub approval consumption, existing Bundle/ZIP/reserved-storage composition and completion gating.
- Modify `src/phase1/postgres-adapters.ts` only if needed to expose typed SQL interfaces; do not change Web validation or schema. GitHub-specific approval and Job adapters remain in the GitHub-specific module.
- Modify `src/phase1/bundle.ts`: optional fixed-source provenance/license metadata and supplemental file support, included in `SHA256SUMS` and `verifyBundle`; preserve current callers/contracts.
- Modify `functions/scribephase1/index.ts`: wire fixed GitHub acquisition to the existing authenticated fixed routes; keep Web acquisition disabled and all existing routes unchanged.
- Add `tests/github-document-provider.test.ts` and `tests/github-live-acquisition.test.ts`; extend `tests/neon-phase1.test.ts` only for route wiring if needed.
- Update the existing design and plan documents only; do not create additional design/plan documents.

### Task 5: GitHub fixed-source and license-first provider

**Interfaces:**
- Export constants for repository, commit, five document paths, LICENSE path, provider name, fixed source identity, and maximum 7 HTTP requests.
- Export a provider factory using an injected `GuardedHttpTransport`-compatible interface and pre-request budget callback; return source bytes, transformed Markdown, original/converted SHA-256, Git blob SHA where independently verified, license identity/hash, failures, warnings, and coverage.
- Every URL must be derived internally from constants. Provider must fetch LICENSE first and abort without any document request unless MIT/copyright checks pass.

- [ ] Add offline failing tests for exact allowlist, path/commit/traversal/host rejection, redirects, 403/429/partial/oversized/body format, budget-before-request, license-first order and failure gate.
- [ ] Add tests proving MDX JSX/import/instruction content is not executed, unsupported syntax survives visibly or is warned, and source/converted hashes differ when conversion changes bytes.
- [ ] Run focused tests on Node 24 and observe the expected failures.
- [ ] Implement the smallest dedicated provider; use the pinned transport, no token/auth headers, no redirects and no retries.
- [ ] Run focused tests and verify no test uses external network.

### Task 6: Fixed GitHub authorization, Job, Bundle and artifact

**Interfaces:**
- Fixed Job ID: `phase1e-opencode-github`.
- Fixed artifact key: `probes/phase1/reserved-v1/opencode-github-phase1e.zip`.
- Add GitHub-only approval issue/consume logic over existing approval columns, comparing a fixed serialized identity that includes provider, repository, commit, exact six paths, and five-document limit. Preserve expiry, revoked/consumed checks, hashed bearer token, and consume-once semantics.
- Add GitHub-only Job identity validation over the existing Job table; do not loosen `PostgresJobRepository` or `validateScopedUrl`.
- Bundle metadata must record provider/repository/commit, source paths/URLs, original and transformed SHA-256, license identity/hash, timestamps, per-file successes/failures, warnings and coverage. Include unchanged `licenses/opencode-MIT.txt` before generating checksums.

- [ ] Add failing tests for GitHub authorization binding/replay/Web-token rejection; fixed Job and artifact identity; missing license; license-inclusive manifest/checksum; ZIP round trip; and download denial before matching committed completion.
- [ ] Run focused tests and confirm failure.
- [ ] Implement GitHub-only adapters/coordinator with one acquisition attempt, fixed order, sequential document requests, Bundle verification, ZIP verification, reservation/readback/receipt, and Job completion.
- [ ] Ensure any error or ambiguous state is terminal and non-downloadable; do not retry or reissue.
- [ ] Run focused tests and existing Bundle/ZIP tests.

### Task 7: Authenticated Function wiring and full offline verification

- [ ] Extend Function tests first for Bearer protection, empty fixed request, no arbitrary source inputs, one-shot acquisition and completed-artifact-only ZIP response.
- [ ] Wire the GitHub coordinator behind fixed routes without enabling the Web coordinator or changing existing routes/auth behavior.
- [ ] Run `node --version`, `npm ci`, `npm test`, and `git diff --check`; require Node 24 and all original 90 tests plus new tests to pass.
- [ ] Build the Node 24 prebuilt Function bundle and verify it contains the fixed routes/provider, no credentials, no arbitrary URL path, and unchanged environment variable names.
- [ ] Stop before live operations if tests, identity, policy, safety, budget, Free/no-additional-spend, or deployment conditions are uncertain.

### Task 8: Existing Draft PR #8, Deployment 5, and one live proof

- [ ] Reconfirm branch `feature/neon-phase1-live-acquisition`, expected base and PR HEAD ancestry; update existing PR #8 only. Never create a PR or touch the existing untracked owner runtime plan.
- [ ] OAuth read-only preflight: Free plan; project/branch/endpoint; Deployment 4/runtime; environment names; private bucket; existing schema; counters. No secrets in output.
- [ ] Confirm exact counters and remaining budgets against worst case: one deployment, existing invocations, at most 6 planned GitHub HTTPS requests and 7 local ceiling, up to one artifact PUT plus bounded verification GETs, DB rows, 20 MiB storage, 100 MiB transfer, $0 additional spend.
- [ ] Commit and push tested implementation to the branch; update PR #8; build/preflight from exact HEAD.
- [ ] Deploy once only as Deployment 5 using the approved prebuilt Node 24 entrypoint and `--no-bundle`. A failure consumes the deployment allowance; do not retry.
- [ ] Verify authenticated health and unchanged budgets before issuing one expiring GitHub-scoped approval. Never print/store the raw token in logs or public evidence.
- [ ] Invoke the fixed acquisition route once. Validate license-first result, source/converted hashes, coverage, persistent counter deltas, ZIP CRC/SHA, `SHA256SUMS`, manifest, MIT text, actual document content, committed receipt, private storage and authenticated no-store download.
- [ ] Record safe metadata/hashes and result in Issue #3 and PR #8. Mark owner browser download `NOT_VERIFIED` unless confirmed. Stop at Human Owner Checkpoint; no merge or follow-on task.

## Execution Notes

Execute natively in this session with test-first changes. No subagents or independent review. Do not begin a live operation after an ambiguous prior operation. Stop if the fixed source, rights, safety, budget, schema, storage, or deployment prerequisites are not satisfied.
