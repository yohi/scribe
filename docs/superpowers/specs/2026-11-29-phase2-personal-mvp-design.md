# Phase 2 Personal MVP — implementation design

## Intent

Deliver Issue #9 as one bounded implementation task: a private browser-managed
document library for one Human Owner, supporting source registration, an
explicitly authorized GitHub manual refresh, snapshot browsing, and authenticated
Markdown/manifest/ZIP downloads. The objective is a usable service implementation,
not a claim that it has been deployed or operationally verified.

## Approaches

1. **Extend Phase 1 safety primitives (chosen).** Keep Cloudflare Workers + Access
   as the UI/API edge and Neon Functions/Node.js 24, PostgreSQL, and private Neon
   Object Storage as the backend. Reuse the fixed GitHub provider's guarded
   transport, reservation/receipt and bundle integrity patterns. Generalize
   registration metadata, but allow acquisition only for separately authorized
   GitHub sources. This minimizes duplicate security logic and preserves the
   requested architecture.
2. Generalize the fixed provider directly to arbitrary GitHub refs/paths. This
   couples registry input to outbound authority and expands the security surface;
   it is rejected unless authorization, bounded commit resolution and path
   validation can remain distinct and fail closed.
3. Replace Phase 1 acquisition and persistence with a new provider/runtime. This
   duplicates established guards and adds migration risk without helping the
   Personal MVP; rejected.

## Goals

- Owner-only UI: create/edit/list sources; inspect permission status, jobs,
  snapshots, Markdown documents, and failure reasons; trigger manual refresh.
- Authenticated API with Cloudflare Access JWT signature, issuer, audience,
  expiry, and Owner identity verification. Protect Neon separately with
  service-to-service authentication; no browser-visible backend secret.
- PostgreSQL source/job/snapshot/budget records; private immutable artifacts
  with stable snapshot IDs, provenance, source commit, license, coverage,
  SHA-256 manifest, persistent reservation, and committed receipt.
- Fixed-scope GitHub provider reusing Phase 1 security controls. Registration
  never implicitly grants acquisition. Arbitrary URL/Web crawl remains HOLD.
- Individual Markdown, combined Markdown, manifest, and ZIP downloads bound to
  a single authorized immutable snapshot. Preview treats Markdown as untrusted
  text; no HTML, script, MDX, or remote resource execution/fetch.
- Preserve the prior latest on every failed, partial, unauthorized, over-budget,
  or uncertain artifact. Record a versioned collection compatibility fingerprint;
  until a complete run for incompatible settings succeeds, reject latest
  promotion and disclose the previous configuration.
- Deterministic offline regression, security, persistence, and snapshot tests;
  update existing docs to match implemented and unverified behavior.

## Non-goals and stop conditions

- No daily/weekly scheduler, Public Library, arbitrary web crawling, LLM, paid
  fallback, self-host dependency, automatic merge, or follow-on task.
- No Cloudflare deployment/configuration, Access change, Neon deployment/schema
  application, secret issuance, live acquisition, or new cloud resource in this
  task. Stop before any such action and present the exact target identity,
  change, worst-case consumption, free allowance, and stop mechanism for Owner
  authorization.
- Preserve Phase 1 evidence, reservations, and objects. Do not claim R01–R11,
  AC01–AC08, production security, cost, or browser retrieval verified unless
  actually demonstrated.
- Finish at implementation + offline verification + implementation-aligned
  docs + Draft PR, or a clearly documented blocker.

## Constraints and implementation calls

- Expected base: `e87d42aa8d9b62aec1aa3737f832fe926275d0ec`; Phase 1 evidence
  HEAD `173d75266babf14c94839519b23562eb6bbd8aa2`, existing Deployment 5.
  Include the HEAD difference in Phase 2 verification; do not rerun Phase 1.
- Implement the Neon API as a distinct Node.js 24 function boundary. Validate
  requests at both edge and backend. Use constant-time service credential
  comparison, bounded bodies, no credential logging, and fail closed if
  authentication configuration is absent.
- Only pre-authorized sources may perform provider requests. Use a finite
  request allowlist, persistent budget reservation before I/O, non-retrying
  handling for ambiguous writes, and license/commit verification before
  publication.
- Store staged artifacts under immutable unique keys; verify exact object bytes
  against a database receipt before serving. Promote latest only in a
  conditional database transaction after a complete, compatible snapshot is
  committed. Retain uncertain/orphaned evidence; no cleanup task.
- Serve downloads as attachments with safe content types and no shared caching.
  Render Markdown as escaped text or a strictly inert representation.
- Use existing Node TypeScript-strip test conventions and fixtures/mocks.
  No cloud credentials or live services in tests.

## Acceptance evidence

1. `npm test` and all added offline integration/security regressions pass.
2. Tests cover JWT/service authentication, owner-only routes, source
   authorization separation, persistent budget concurrency/exhaustion, job
   idempotency/state, rights and partial failure, source/config compatibility,
   immutable snapshot/latest promotion, receipt/hash checking, ZIP integrity,
   private download and inert preview.
3. UI exercises source CRUD, manual run, status/failure, history, browse/preview,
   and all four download formats using a local fixture flow.
4. Docs describe the actual runtime/API, restrictions, unverified deployment
   steps and the explicit Owner checkpoint for live operations.
5. Draft PR references Issue #9, records implementation/verification evidence,
   and does not request or imply deployment approval.
