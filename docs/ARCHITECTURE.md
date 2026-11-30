# Architecture (initial design proposal)

## Deployment
Cloudflare Workers (TypeScript, Hono candidate, Static Assets UI), Access owner authentication, D1 metadata, private R2 object store, Cron Triggers and Workflows. Browser Run /crawl REST API is first acquisition provider; render=false default, JavaScript opt-in only after security and budget proof. No Queues, Vectorize, Workers AI or paid dependencies required by design. Local Docker/Python/MarkItDown later, with the same bundle contract and separate implementation of safe HTTP fetch. Native Markdown fast path optional; do not assume llms.txt is complete. Agent Compass informs registry/fingerprint/manifest design but is not a dependency.

```mermaid
flowchart TD
  U[Authenticated UI / REST] --> A[Worker API]
  C[Cron UTC] --> A
  A --> D[(D1 registry and job ledger)]
  A --> W[Workflow]
  W --> P[Browser Run provider]
  P --> W
  W --> R[(Private R2 objects and exports)]
  W --> D
  D --> A
  R --> A
  A --> X[Authorized download / optional consumers]
```

## Source, job and snapshot model
D1: sources (id, config revision, scope, provider, timezone, cron, next due, enabled, budgets); jobs (id, source, scheduled slot, config revision, lease/fencing token, provider job id, cursor, status, error, counters); observations (canonical URL, returned URL, outcome, timestamp, validators/digest, warning); snapshots (id, parent, coverage, manifest digest, state); source head (last complete snapshot and observation state); publications (explicit approved snapshot, rights metadata, revocation); budget reservations (provider/account/app window, counters, state).
R2: immutable content objects keyed by SHA-256 of exact normalized body, staged manifest and exports keyed by snapshot; no public bucket. D1 holds authoritative pointers. Do not put per-page timestamps in hashed body; metadata belongs in manifest.

## Execution
1. Cron dispatches due rows by bounded batch, UTC stored timestamps; source local timezone converted at scheduling. Daily 03:00 JST is proposed default, weekly full reconciliation; missed runs coalesce rather than create a catch-up storm. Manual runs use same lock/budget. Persist dispatch intent before workflow start; recover an interrupted dispatch without duplicate active jobs.
2. Claim one active job per source using atomic conditional update and fencing. Reserve budget before remote calls. Pin source config revision; never activate a result after config or lease changes. Submit crawl with explicit limit/depth/scope, external links and subdomains disabled, markdown format and no credentials. Browser Run submission returns async ID. Persist it; if submission outcome ambiguous, stop and reconcile rather than blindly retry a billable POST.
3. Poll status with bounded backoff/sleep/deadline; retrieve every cursor page, detect loops, validate returned URLs, deduplicate canonical IDs, preserve per-page outcomes and enforce total bytes/counts. Store batches directly to R2; keep workflow state small. Reject malformed provider results. Do not assume provider completion means complete site coverage.
4. Compare content hashes. Incremental jobs may use modifiedSince with overlap and cache policy; absent pages are not deletions. Full reconciliation uses no modifiedSince and fresh cache policy, compares explicit observed scope; distinguish 404/410 from 403/429/timeouts and missing discovery. Confirm deletion only via explicit reliable evidence (e.g. repeated definitive absence in full runs with direct validation); otherwise keep prior document and mark uncertain. Avoid watermark advancement on incomplete runs.
5. Stage immutable objects, manifest and export with exact digests; validate references and limits. Publish latest-complete pointer only in an atomic D1 conditional transaction after all required objects exist and hashes/coverage pass. A failed or obsolete job cannot move pointer. No cross-store atomicity claim; orphan staged data is retained until safe cleanup. A successful incremental merge can create a complete-within-previous-coverage snapshot only if no unresolved failure and coverage basis is explicit; it does not refresh full-discovery time.
6. Separate job outcome (queued/running/complete/partial/failed/cancelled/blocked), coverage and freshness. Track last_checked_at, last_successful_sync_at, last_full_reconciliation_at, source_modified_at (nullable), next_sync_at and per-page observed time. Freshness is age relative to configured SLA, not proof of equality with source. Expose current job state even when serving old latest.
7. Retention and cleanup are separately authorized/configured: reference graph, protected snapshots, grace period and bounded work; failed cleanup never breaks live downloads.

## API proposal
POST /api/v1/sources; GET /api/v1/sources; POST /api/v1/sources/{id}/sync; GET /api/v1/jobs/{id}; GET /api/v1/sources/{id}/snapshots; GET /api/v1/sources/{id}/latest (resolve immutable ID); GET /api/v1/snapshots/{id}/manifest, /documents, /export?format=zip|markdown, /changes. All private by default. Separate public read route with explicit publication ID; no private ID fallback. Authorize before any existence disclosure; responses distinguish unavailable latest and stale latest. Downloads use exact stored bytes; aliases resolve once per request. Idempotency keys for writes; bounded pagination and input. REST is canonical initial interface, CLI/MCP later.

## Provider boundary
Provider capabilities, submit, poll, page results and cancel (where supported); normalized observations with explicit unsupported/unknown fields, source identity and provenance. No provider-specific schema leaks into bundle core. Local variant will use controlled HTTP fetching and MarkItDown convert_stream; browser rendering separate isolated provider. Adapters consume verified bundles; no direct writes into another project's database. Adapter contracts not yet inspected.

## Feasibility gates
Cloudflare Free has tight active CPU and workflow state limits. Benchmark hash/normalization/ZIP, stream or bounded batches; large exports must be staged or generated by separately approved local provider if limits cannot be met. No unbounded memory/CPU or automatic paid upgrade. Validate managed crawl redirect/destination isolation, terminal states, quota behavior and real conversion quality before enabling live arbitrary source registration. Until then use fixtures and specifically approved source(s) only, and disable any route whose security guarantee cannot be established.

Official references (checked 2026-11-29; account behavior untested):
- [Browser Run crawl](https://developers.cloudflare.com/browser-run/quick-actions/crawl-endpoint/)
- [Crawl API create](https://developers.cloudflare.com/api/resources/browser_rendering/subresources/crawl/methods/create/)
- [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/)
- [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)
- [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [MarkItDown](https://github.com/microsoft/markitdown)
- [Agent Compass](https://github.com/yohi/agent-compass)

## Owner-approved Phase 1 direction (2026-11-29)

This direction supersedes the initial Cloudflare-first acquisition/storage proposal above for Phase 1 feasibility. Neon Functions (Node.js 24 / TypeScript) is the primary runtime candidate, with a guarded HTTPS provider, Neon PostgreSQL for persistent job and one-time approval state, and private Neon Object Storage. Cloudflare Workers / Access remain frontend and authenticated-edge candidates; Browser Run `/crawl` stays **HOLD**. The existing bundle, manifest, SHA-256, ZIP, and fixture contracts remain the core.

The limited offline implementation adds DNS/public-unicast validation, pinned TLS connections with hostname and peer checks, redirect revalidation, no proxy-based transport, bounded HTML/native-Markdown handling, persistent adapter interfaces, and a disabled-by-default Function handler. Existing Phase 1 ceilings remain 20 pages, depth 2, 256 KiB/page, 2 MiB Markdown total, 8 MiB bundle entries, and 20 MiB ZIP expansion; this HTTP provider is sequential (concurrency 1). No deployment, database schema application, bucket creation, object write, secret registration, trigger, live fetch, or billing change is included. The schema file is preparatory only. If a worker crashes with a queued/running row, an owner must verify that the worker is no longer active before invoking the repository's explicit stale-job recovery; no automatic recovery trigger or scheduler is configured.

Node unit tests do not establish Neon-host runtime behavior. Live acquisition remains disabled until the deployed runtime’s DNS, socket pinning, TLS, peer-address, redirect, proxy, authentication, time, and resource behavior is separately demonstrated and approved. Free allowances and account quotas remain unverified; no paid fallback or upgrade is allowed.

## Phase 2 Personal implementation (offline-tested, not deployed)

The current edge Worker validates the Cloudflare Access JWT (RS256 signature,
issuer, audience, expiry/not-before, and configured Owner email) before serving
the private UI or proxying an allowlisted `/api/v1` route. It injects a distinct
Neon service bearer token and the configured Owner identity; browser-supplied
authorization, identity, cookies, and arbitrary upstream URLs are not forwarded.
All private responses use `private, no-store`. The Worker bundle is built without
public client assets.

The Neon Function uses PostgreSQL source, job, snapshot, budget, and object
receipt repositories with private Object Storage. Its routes are independently
service-authenticated and Owner-bound. Registration does not grant permission;
manual acquisition requires explicit permission and confirmed rights. Latest
promotion requires complete coverage, a compatible source fingerprint, and
verified committed object receipts. The owner UI serves Markdown only as
escaped text in a `<pre>`.

`cloudflare.config.ts` declares required secrets without values; the additive
Phase 2 SQL in `src/phase1/postgres-schema.sql` is preparatory only. No Worker,
Access policy, Neon Function, schema, bucket, secret, or account resource has
been created or changed. The local `cf build` and mock-backed tests are not
runtime or account evidence. Current fixed bounds are documented in the
implementation record; no scheduler or arbitrary web fetch route exists.
