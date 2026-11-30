# Phase 2 PR #10 Review Remediation Plan

**Target:** `yohi/scribe` PR #10, reviewed head `64754c4d2f456939d8d6e1cac62e113690a7c203`

**Scope:** F-001–F-005 only. Keep the feature branch and Draft PR; do not deploy,
apply schema, access live services, change secrets/resources, raise budget limits,
or modify Phase 1 evidence or objects.

## Invariants

- Keep the Phase 2 limits at 2 jobs, 20 GitHub HTTPS requests, 10 Object PUTs,
  and 40 Object GETs.
- A changed acquisition fingerprint invalidates permission and rights
  confirmation in the same database operation; display-name-only edits do not.
- The durable job identity, its budget reservation, current source authorization,
  and configuration revision must be checked before external acquisition.
- A completed snapshot, completed job, and latest pointer are published in one
  atomic database operation after Object Storage work and verification finish.
- Persist one ZIP bundle and one receipt per snapshot. Validate stored ZIP
  contents using the existing bounded stored-ZIP reader before serving any
  extracted artifact. Reserve all expected Object operations before writes.
- Unknown or unsupported license evidence and explicit per-document conflicting
  rights notices stop acquisition before later document requests. Do not infer
  legal permission from an SPDX identifier.
- No ambiguous Object PUT is retried; previous snapshots and latest remain intact.
- SQL-executor tests are not evidence of PostgreSQL transaction/concurrency
  behavior. If no isolated PostgreSQL is available, record that as
  `NOT_VERIFIED`.

## Execution Order

1. **F-001 — permission binding**
   - Add repository/API tests for fingerprint-changing edits resetting permission,
     display-name-only edits preserving permission, and stale-revision grants being
     rejected.
   - Implement conditional SQL update and revision/fingerprint-bound permission
     confirmation; pass revision/fingerprint from the UI.
   - Verify sync dispatch and final snapshot checks use the same durable identity.
2. **F-002 — bounded ZIP storage**
   - Extend snapshot tests to five documents and two snapshots with fixture budget
     accounting; assert 4 PUTs total, each artifact read is receipt/hash checked,
     and GETs stay within 40.
   - Store bundle and receipt only. Extract individual Markdown, combined
     Markdown, and manifest from the verified bundle under ZIP limits.
3. **F-003 — atomic publication**
   - Add tests proving final snapshot commit, job completion, and latest promotion
     use one repository operation and preserve the prior latest on failed
     eligibility.
   - Replace separate terminal writes with a conditional single-statement
     PostgreSQL publication operation. Reconcile uncertain results by rereading
     durable state; otherwise report unknown.
4. **F-004 — idempotent job claim**
   - Add sequential and concurrent duplicate-key tests and verify duplicate
     requests return the existing job without reserving another job budget or
     starting acquisition.
   - Claim a job and reserve its budget atomically in the repository. Bind the
     key to source, config revision, and fingerprint; return conflict on mismatch.
5. **F-005 — license and document rights**
   - Add provider fixtures proving unknown/unsupported licenses trigger zero
     document requests, conflicting SPDX/frontmatter/license/copyright notices
     stop at the first conflicting document, and Phase 1 fixed-MIT checks remain.
   - Share/refactor the explicit conflicting-notice guard without weakening the
     fixed provider; identify only the explicitly recognized license forms before
     document acquisition.
6. Update the Phase 2 operational/results documentation with exact changed
   storage/budget behavior and verification limits.
7. Run focused tests after each red/green change, then the full test suite,
   audit, Worker build, diff checks, and Node 24 tests if a Node 24 runtime is
   available. Do not claim live PostgreSQL verification from mocks.
8. Recheck branch/remote/PR identity, commit and push only scoped changes, update
   PR #10's body with findings and verification status, confirm it remains
   open/draft, and stop at the Owner checkpoint.

## Current verification status

- F-001–F-005 implementation and offline regression coverage are complete.
- Node.js 26.10.0: 162/162 tests passed; Worker build passed; production
  dependency audit reported 0 vulnerabilities; `git diff --check` passed.
- Node.js 24 is not installed/available in this workspace.
- `pg_isready` reports no response on the local PostgreSQL socket. The SQL
  repository tests use deterministic executors, so transaction and concurrent
  execution against real PostgreSQL remain `NOT_VERIFIED`.
- No live resource was accessed or changed. The required push/PR update is
  restricted to the existing feature branch and Draft PR.
