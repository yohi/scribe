# Phase 2 Personal MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Issue #9's private, authenticated document library with manually triggered GitHub snapshots and immutable authenticated exports.

**Architecture:** Cloudflare Worker serves the owner UI, verifies Cloudflare Access JWTs, and proxies versioned API requests using a separate service credential. A Node.js 24 Neon Function owns source authorization, jobs, budgets, PostgreSQL metadata, and private Object Storage. Reuse the Phase 1 bounded GitHub transport, reservation/receipt, bundle and ZIP integrity primitives.

**Tech Stack:** TypeScript on Node.js 24 (Node built-in type stripping for tests), Cloudflare Workers WebCrypto/Fetch APIs, Neon Functions, PostgreSQL, Neon private S3-compatible Object Storage, existing Phase 1 modules.

**Spec:** `docs/superpowers/specs/2026-11-29-phase2-personal-mvp-design.md`

## Global Constraints

- Base is `e87d42aa8d9b62aec1aa3737f832fe926275d0ec`; Phase 1 evidence HEAD is `173d75266babf14c94839519b23562eb6bbd8aa2`; existing Neon Deployment is 5.
- Never access the live Cloudflare or Neon environment, apply SQL, deploy, change Access, issue secrets, create resources, or acquire live documents in this task.
- GitHub source registration does not authorize retrieval; authorization must be a separate explicit Owner action recorded in PostgreSQL.
- GitHub destinations only; no arbitrary URL or web crawling, no redirects, no cookies/tokens to upstream, no retries after ambiguous writes.
- Budget reservations are persistent and occur before each network or object-store operation; keep uncertain consumption reserved.
- Never promote partial, failed, rights-unknown, incompatible, or receipt-unverified data; keep previous latest and every historical object.
- Markdown preview is inert text; no raw HTML, JavaScript, MDX, or external resource loads.
- No daily cron, paid fallback, public publication, automatic merge, or follow-on task.

## Review Focus

- Expired, wrong-audience, wrong-issuer, bad-signature, or non-owner Access JWT → reject before proxying or revealing resource existence (Task 5 tests).
- Registered-but-not-authorized source or unsupported GitHub host/ref/path → reject before budget reservation or DNS/network (Tasks 2 and 4 tests).
- Concurrent budget/source-job claims and duplicate dispatch → one winner; loser produces no network or object write (Task 3 tests).
- Partial acquisition, changed incompatible configuration, unknown rights, uncertain PUT, corrupt receipt → old latest remains intact (Tasks 3, 4, and 7 tests).
- Malicious Markdown and archive paths/headers → inert preview and safe authenticated attachment only (Tasks 6 and 7 tests).

---

### Task 1: Generalized bounded GitHub document provider

**Files:**
- Modify: `src/phase1/github-document-provider.ts`
- Test: `tests/github-document-provider.test.ts`
- Modify: `src/phase1/limits.ts` only if provider ceilings need an explicit Phase 2 constant

**Interfaces:**
- Consumes: existing `GitHubDocumentProviderOptions`, `GuardedHttpTransport`, fixed-file safety helpers.
- Produces: `createGitHubDocumentProvider(options)` accepts a validated `{ owner, repository, ref, paths, maxDocuments }` source descriptor; result reports resolved commit SHA, exact source identity, license identity, per-document hashes, warnings and complete/partial coverage.

- [ ] **Step 1: Write failing tests** named `provider resolves only bounded GitHub refs`, `provider pins fetched files to resolved commit`, `provider rejects unsafe path/ref before reservation`, `provider requires an identified license before documents`, and `provider treats MDX as inert text`. Assert the host/path allowlists, bounded file count/bytes, commit provenance, no redirect, license evidence, and no network before rejection.
- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/github-document-provider.test.ts`; confirm the new API/tests fail against the fixed-only provider.
- [ ] **Step 3: Implement** the parameterized provider and validated commit-resolution request while retaining the pinned HTTPS transport, per-request persistent reservation, strict response validation, and existing fixed-provider behavior through the default test fixture.
- [ ] **Step 4: Run** the provider test file; expect all tests to pass without weakening existing fixed-path/rights tests.

### Task 2: Phase 2 schema and persistent repositories

**Files:**
- Modify: `src/phase1/postgres-schema.sql` (append Phase 2 tables; do not alter Phase 1 tables)
- Create: `src/phase2/model.ts`
- Create: `src/phase2/postgres-repository.ts`
- Test: `tests/phase2-postgres-repository.test.ts`

**Interfaces:**
- Produces: `SourceRepository`, `JobRepository`, `SnapshotRepository`, and `BudgetRepository` interfaces; PostgreSQL implementation accepts existing `SqlExecutor`.
- Source data includes config revision, permission state, collection fingerprint and latest snapshot ID. Job rows are unique/idempotent and enforce one active job per source. Snapshot rows store immutable IDs, commit, license, coverage, config fingerprint and receipt. Budget rows store limit/reserved/committed counts.

- [ ] **Step 1: Add failing SQL-executor tests** named `source permission is explicit`, `job claim has one concurrent winner`, `budget reservation is atomic and durable`, `snapshot promotion requires compatible complete receipt`, and `phase2 schema leaves phase1 tables unchanged`. Assert values and SQL guards using a deterministic fake SQL executor.
- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/phase2-postgres-repository.test.ts`; confirm expected failures.
- [ ] **Step 3: Implement** typed models, additive Phase 2 schema, parameterized queries and transactional/conditional reservation, job claim, and latest-promotion methods. Never implement runtime schema application.
- [ ] **Step 4: Run** the repository tests and existing `tests/neon-phase1.test.ts`; expect both to pass.

### Task 3: Immutable snapshot storage and artifact assembly

**Files:**
- Create: `src/phase2/snapshot-service.ts`
- Create: `src/phase2/phase2-storage.ts`
- Test: `tests/phase2-snapshot.test.ts`
- Reuse: `src/phase1/bundle.ts`, `src/phase1/zip.ts`, `src/phase1/reserved-storage.ts`, `src/phase1/neon-storage.ts`

**Interfaces:**
- Consumes: repository interfaces from Task 2 and verified provider results from Task 1.
- Produces: `SnapshotService.commit(jobId, source, result): Promise<Snapshot>` and `SnapshotService.readArtifact(snapshotId, format): Promise<VerifiedArtifact>`, where `format` is `"document" | "combined" | "manifest" | "zip"`.

- [ ] **Step 1: Write failing tests** named `partial result never promotes latest`, `unknown license never promotes latest`, `incompatible fingerprint requires complete acquisition`, `uncertain object PUT never retries or publishes`, `receipt hash is checked on every read`, and `zip manifest and document digests match exact bytes`.
- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/phase2-snapshot.test.ts`; confirm failures.
- [ ] **Step 3: Implement** reservation-before-write, immutable unique keys, SHA-256 receipt verification, manifest/combined/ZIP assembly, and conditional latest promotion only after all bytes and compatibility/coverage/rights checks succeed.
- [ ] **Step 4: Run** snapshot, bundle, ZIP and reserved-storage tests; expect all to pass.

### Task 4: Neon Function API and manual acquisition lifecycle

**Files:**
- Create: `functions/scribephase2/index.ts`
- Create: `src/phase2/api.ts`
- Create: `src/phase2/service-auth.ts`
- Test: `tests/phase2-api.test.ts`
- Modify: `package.json` only for a lockfile-backed runtime dependency that is necessary and not already present

**Interfaces:**
- Produces: `createPhase2Handler(dependencies): (request: Request) => Promise<Response>`; JSON API routes for sources CRUD/permission, manual sync, job status, snapshot history, documents, and private artifacts. Backend requires a separate `Authorization: Bearer` service credential and rejects missing/malformed credentials before database or provider calls.
- Injects DB, storage, provider factory, and clock through dependencies so every API behavior is offline-testable.

- [ ] **Step 1: Write failing tests** named `service auth precedes parsing and database`, `source CRUD does not grant permission`, `manual sync claims one job and reserves before GitHub`, `job reports safe failure reason`, `partial run keeps latest`, `owner-only artifact routes bind immutable snapshot`, and `request body and path are bounded`.
- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/phase2-api.test.ts`; confirm expected failures.
- [ ] **Step 3: Implement** strict route parsing, constant-time service-token comparison, bounded request bodies, distinct permission grant/revoke, manual job dispatch, safe public error mapping, and authenticated artifact reads.
- [ ] **Step 4: Run** API tests, existing Neon Function tests, and all phase1 tests; expect all to pass.

### Task 5: Cloudflare Access Worker and private UI/API proxy

**Files:**
- Create: `workers/personal/src/index.ts`
- Create: `workers/personal/src/access-jwt.ts`
- Create: `cloudflare.config.ts` (secret binding declarations only; no secret values)
- Create: `vite.config.ts`, `workers/personal/config.ts` (local Worker build entrypoint; no public assets)
- Modify: `package.json`, `package-lock.json` (pin local `cf`, Vite, and Cloudflare Vite plugin dependencies)
- Test: `tests/personal-worker.test.ts`

**Interfaces:**
- Produces: Worker `fetch(request, env)` and `verifyAccessJwt(token, config, now): Promise<OwnerIdentity>`. Environment contains Access issuer/audience/Owner identity and a backend service-token binding; no credential may enter browser responses.
- Worker proxies API requests to the configured Neon Function origin only after JWT verification; all unrecognized API routes deny by default.

- [x] **Step 1: Write failing tests** named `Access JWT validates signature issuer audience expiry owner`, `unauthenticated API never contacts Neon`, `backend secret is not in HTML or response`, `proxy sets service auth and strips client auth headers`, and `unknown route fails closed`. Use a generated local WebCrypto key/JWKS fixture and mock backend.
- [x] **Step 2: Run** `node --experimental-strip-types --test tests/personal-worker.test.ts`; confirm expected failures.
- [x] **Step 3: Implement** RS256 JWKS verification with bounded cache, exact issuer/audience/expiry/identity checks, private no-store responses, safe request forwarding, and configured backend origin validation. No user-supplied URL is proxied.
- [x] **Step 4: Run** Worker tests and inspect emitted HTML/API responses for any service credential; expect tests pass and no secret values.

### Task 6: Owner source, job, snapshot, browse and download UI

**Files:**
- Create: `workers/personal/src/app.html`
- Create: `workers/personal/src/app.ts`
- Test: `tests/personal-ui.test.ts`
- Modify: `workers/personal/src/index.ts` to serve the app and its same-origin API calls

**Interfaces:**
- UI operations call only same-origin `/api/v1/*` routes. Source permission state is explicitly displayed; a source cannot be synced until Owner permission is granted.
- Preview renders Markdown as escaped text in a `<pre>`; download buttons target immutable snapshot/document IDs.

- [x] **Step 1: Write failing tests** named `source form captures repository branch path and limit`, `registration shows permission as pending`, `job and failure reason are visible`, `snapshot documents and download formats are linked`, and `untrusted Markdown is never inserted as HTML`.
- [x] **Step 2: Run** `node --experimental-strip-types --test tests/personal-ui.test.ts`; confirm expected failures.
- [x] **Step 3: Implement** a compact responsive source list/editor, permission indicator/action, manual refresh, job status/failure, snapshot history, document list/reader, and individual/combined/manifest/ZIP download links. Avoid external fonts/scripts/styles and `innerHTML` for content.
- [x] **Step 4: Run** UI tests and static checks for remote-resource URLs and unsafe HTML sinks; expect pass.

### Task 7: Offline integrated regression, docs and Draft PR

**Files:**
- Create: `tests/phase2-offline-integration.test.ts`
- Modify: `docs/REQUIREMENTS.md`, `docs/ROADMAP.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/DOCUMENT_BUNDLE.md`, `docs/PHASE1_RESULTS.md` only where needed to distinguish evidence vs. unverified behavior
- Modify: `README.md`
- Modify: `.github/PULL_REQUEST_TEMPLATE.md` or `.github/PULL_REQUEST_TEMPLATE/*` if present; otherwise use repository default PR form

- [x] **Step 1: Add an offline integrated test** named `personal flow registers authorizes acquires snapshots browses and exports` that uses fake GitHub responses, SQL, and object storage to exercise the complete worker-to-Neon flow and exact document/combined/manifest/ZIP hashes.
- [x] **Step 2: Run** `node --experimental-strip-types --test tests/phase2-offline-integration.test.ts`; the wired flow passes.
- [x] **Step 3: Implement** the fixture harness and update docs to distinguish implemented offline guarantees, initial authorized GitHub scope, absent deployment/schema application, required Owner live checkpoint and current limits.
- [x] **Step 4: Run** `npm test`, `npm audit --omit=dev`, and `git diff --check`; all 148 tests pass, no dependency advisories, and no whitespace errors. Record that Phase 1 operational delta is `e87d42a` vs `173d752`.
- [x] **Step 5: Inspect** the complete diff and verify no live cloud calls, secrets, Phase 1 evidence edits/deletions, unrelated changes, or automatic scheduler.
- [x] **Step 6: Create** a Draft PR against `master` referencing Issue #9, with implementation, test evidence, unverified live checklist, exact proposed budget bounds, and stop/rollback actions. Do not merge; Draft PR #10 created.
