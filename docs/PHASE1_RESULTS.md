# Phase 1 bounded feasibility result

**Result: LIMITED (offline fixture path only).** This is a feasibility harness, not the Personal MVP. No live crawl, Cloudflare deployment, R2 write, or browser download was performed.

## Phase 2 implementation verification (offline only)

This is a separate evidence record from the Phase 1 result above. The Phase 2
branch was based on `e87d42aa8d9b62aec1aa3737f832fe926275d0ec`; the preserved
Phase 1 evidence HEAD was `173d75266babf14c94839519b23562eb6bbd8aa2`. The HEAD
difference is recorded, not reconciled by rerunning or editing Phase 1 evidence.

Phase 2 code now includes an Access JWT-verifying Cloudflare Worker and private
same-origin UI/API proxy, a service-authenticated Neon Function API, additive
PostgreSQL repository/schema, bounded GitHub repository/ref/path acquisition,
budget reservations, immutable object receipts, compatible complete-snapshot
promotion, and owner-only document/combined/manifest/ZIP routes. `npm test`
exercises the local contracts, including a fake Worker → Neon handler →
SQL/Object Storage/GitHub fixture flow (162 tests in the remediation run). `cf
build` produces a Worker bundle with no client assets. These are local
implementation checks only.

### PR #10 review remediation (offline only; reviewed HEAD `64754c4d`)

- **F-001:** acquisition fingerprint changes now reset permission to `pending`
  and rights to `unknown` atomically; display-name-only changes preserve them.
  Source edits and permission confirmations are bound to the expected revision
  and fingerprint. Job claims and each HTTPS-budget reservation recheck the
  durable permission/version.
- **F-002:** each immutable snapshot stores only `bundle.zip` and `receipt.json`.
  Both PUTs and their read-back GETs are reserved before the first write.
  Individual document, combined Markdown, manifest, and ZIP responses are served
  from the stored ZIP only after receipt, archive bounds/paths/CRC, entry
  checksums, manifest and document identities validate. The five-document,
  two-snapshot offline flow used 2 jobs, 14 GitHub HTTPS requests, 4 Object PUTs,
  and 22 Object GETs; all remained within the existing 2/20/10/40 limits.
- **F-003:** staging remains outside a database transaction while Object Storage
  is written. A single guarded PostgreSQL statement then commits the snapshot,
  marks its job complete, and advances latest together, checking source version,
  permission, receipt, coverage and expected parent. An ambiguous result is
  reconciled from durable rows; if those rows cannot be read, the result is
  reported as unknown.
- **F-004:** a single database statement claims a job and reserves the job
  budget. The deterministic source/idempotency reservation prevents same-key
  concurrent or sequential retries from charging budget again or starting
  acquisition; reuse against a different revision/fingerprint conflicts.
- **F-005:** the parameterized provider identifies only explicitly supported
  license forms before fetching documents and stops on conflicting SPDX/
  frontmatter declarations or explicit third-party/copyright notices. License
  identification does not itself grant legal permission; Owner rights
  confirmation remains a separate required state. The fixed Phase 1 MIT
  verification path remains unchanged.

Verification for this remediation used Node.js **26.10.0**: 162/162 tests,
`npx cf build`, `npm audit --omit=dev` (0 vulnerabilities), and
`git diff --check` passed. Node.js 24 was not available in the environment.
The integration fixture uses in-memory SQL/Object Storage doubles: PostgreSQL
transaction/locking behavior, real concurrent database execution, Neon Node.js
24, live GitHub, and actual account budgets remain **NOT_VERIFIED**.

Not performed: Cloudflare or Neon deployment, Access application/policy changes,
database schema application, bucket/resource creation, secret issuance or
registration, live GitHub acquisition, browser download, account usage/quota
inspection, or any scheduled run. The schema is preparatory; no Cron or
automatic scheduler exists. Real Neon Node.js 24, Worker/Access behavior,
database transaction semantics, network/TLS behavior, actual quotas/costs, and
browser delivery remain **NOT_VERIFIED**. No paid fallback is configured.

Current code bounds: at most 5 documents per source; 7 GitHub HTTPS requests per
job ceiling (one commit lookup, one license, and up to five documents); global
reservations of 2 jobs, 20 GitHub HTTPS requests, 10 object PUTs, and 40 object
GETs. These budgets are prepared in the unapplied Phase 2 schema; the additional
`global:db_rows` seed is not currently consumed by repository code.
Artifact generation inherits the Phase 1 byte/ZIP limits. These are
application-level proposed ceilings, not account plan allowances, measured
costs, or guarantees that a workload fits a free tier.

Required Owner checkpoint before any live operation: name the exact Cloudflare
Worker/Access target, Neon branch/function/database/schema and private bucket;
review the specific proposed binding/secrets and change set; confirm current
plan/quotas and worst-case usage; authorize the bounded GitHub source and one
manual run; define a stop condition and rollback/preservation actions. Until
then, do not deploy, apply schema, create resources, issue/register secrets, or
perform live acquisition.

## Reproduce offline

Requirements: Node.js with built-in TypeScript stripping (`node --experimental-strip-types`; exercised with Node 26.10.0). No npm package install is required.

```sh
npm test
npm run bundle:fixture -- "/tmp/opencode/scribe-phase1-$(date +%s)"
```

The fixture command writes generated files and `bundle.zip` under a new output directory; it refuses to overwrite an existing directory/file. It reports bundle and ZIP byte sizes and SHA-256 values. Generated artifacts are not tracked by Git. The committed fixture pages are synthetic, not copied from OpenCode.

## Observed results

| Check | Result |
|---|---|
| Offline tests | PASS: 37 tests |
| Fixture provider | PASS: 2 synthetic pages |
| Scope/out-of-scope/duplicate handling | PASS |
| Failed pages and page-limit coverage | PASS; marked partial |
| Job timeout and repeated cursor | PASS; rejected |
| Malformed provider response | PASS; rejected |
| Manifest and SHA256SUMS | PASS; document/body and bundle entry digests verified |
| ZIP | PASS; locally generated stored ZIP round-tripped, CRC checked, and external `unzip -t` accepted all entries |
| ZIP traversal/absolute path | PASS; rejected |
| Worker download auth | PASS in a local handler test with simulated `ctx.access`; unauthenticated denied |
| Live authorization gate | PASS; missing any preflight flag denies live operation |
| Coverage count reconciliation | PASS; provider totals, received records, outcomes, and bundled documents must reconcile |
| Browser Run cursor handling | PASS; documented numeric cursor forwarded; string/malformed cursor rejected |
| Consume-once authorization | PASS locally; two independent processes contended for one exclusive receipt and only one consumed it |
| Provider response cap | PASS at 4 MiB boundary; excess rejected while ignoring a false-small `Content-Length` |
| Request deadline | PASS in mock: request aborted and rejected at configured test deadline |
| Markdown caps | PASS at 256 KiB per document boundary; over-limit document and >2 MiB collection rejected |
| Bundle cap | PASS; bounded to 8 MiB before aggregate copy/hash work |
| Cloudflare Browser Run jobs | 0 |
| Acquired live pages | 0 |
| Cloudflare Worker execution | NOT_RUN |
| R2 storage | NOT_RUN |
| Authenticated HTTP download from Cloudflare | NOT_RUN |
| Actual browser download | NOT_VERIFIED |

Local fixture artifact measurement (synthetic content, generated outside the repository):

- Bundle entries: **4,650 bytes**
- Concatenated sorted bundle SHA-256 (excluding ZIP container identity): `750ccf5ff69bbba62deef1ff7b3f1355f9c9725d9197904292f2d69bca7c1052`
- ZIP: **5,622 bytes**
- ZIP SHA-256: `17861db4e827f056c1697718f2c199d46792b24a2c9650c0ee9e595b67522014`

Identity comparison:

- Previous ZIP SHA-256: `61663f210d50fadb4efcf3064a111dab15cd65709f9bc3b3dfd35e8d0b6f1c06` (5,448 bytes)
- Current ZIP SHA-256: `17861db4e827f056c1697718f2c199d46792b24a2c9650c0ee9e595b67522014` (5,622 bytes)
- Changed: **yes**. Reason: manifest now records separate provider-reported, received, successful, failed, duplicate, rejected and omitted counts plus pagination/consistency state. Fixture input and document bodies are unchanged.

These are local Node measurements, not Workers measurements. No Cloudflare usage or actual cost was incurred by a Cloudflare crawl, Worker, or R2 operation (none was run); this is not a zero-cost guarantee.

## Bounded resource and completeness controls

The offline harness enforces these hard bounds. They are conservative design limits, not evidence that the workload fits Workers Free:

| Resource | Bound | Reason |
|---|---:|---|
| Crawl pages | 20 | Phase 1 approved scope; unchanged |
| Provider records per result page / total job | 20 | Align result processing with the maximum crawl request |
| Provider status response | 64 KiB | `limit=1` is intended as a lightweight status response |
| Other Provider HTTP response body | 4 MiB | Bounds streaming buffers and parsed JSON; enforced on received bytes before JSON parsing, not only the header |
| HTTP request deadline | 10 seconds | Bounds a stalled call; retries remain disabled |
| Markdown per document | 256 KiB | Keeps individual strings and encodes bounded |
| Markdown per collection | 2 MiB | Bounds retained text plus the combined Markdown copy |
| Bundle entries before ZIP | 8 MiB | Leaves headroom for document and combined views, manifest, and checksum copies |
| ZIP expanded content | 20 MiB | Existing limit; unchanged |

UTF-8 Markdown sizes are counted without first encoding a copy. Bundle generation preflights a conservative size estimate, then checks the exact entry total before concatenation and aggregate hashing.

Coverage keeps provider-reported total, received records, successful documents, duplicate, rejected, failed, and omitted counts distinct. Job and result totals must agree where both are reported; a complete result also requires received count to equal the provider total, count accounting to reconcile, and pagination completion. Missing totals, unknown/incomplete pagination, caps, failures, rejections, omissions, and mismatches are partial. A complete bounded result is **not** proof of site-wide completeness.

The provider-neutral consume-once contract must succeed before POST. Its local offline implementation creates an exclusive `wx` receipt, flushes file and directory metadata, and never removes or reissues the receipt. Independent-process contention was tested locally. This does not establish durability or exclusivity in any Cloudflare runtime; no such runtime integration is configured, and live submission remains disabled by default.

## Cloudflare preflight

Official documentation was checked on 2026-11-29:

- [Browser Run `/crawl`](https://developers.cloudflare.com/browser-run/quick-actions/crawl-endpoint/) (modified 2026-11-03): POST `https://api.cloudflare.com/client/v4/accounts/{account_id}/browser-run/crawl`, GET the same path with `/{job_id}`, `?limit=1` for lightweight status, `cursor` for paginated records, and optional `limit`/`status`. Its current example returns an integer `cursor` (for example `10`) and passes that value on the next request; this harness accepts only non-negative safe-integer cursors. Job states documented include `running`, `completed`, `errored`, `cancelled_due_to_timeout`, `cancelled_due_to_limits`, and `cancelled_by_user`; results expire after 14 days. The request supports `limit`, `depth`, `formats: ["markdown"]`, `render: false`, `options.includePatterns`, `includeExternalLinks`, `includeSubdomains`, `crawlPurposes`, and `contentUse`. This harness pins `crawlPurposes: ["search"]` and `contentUse: "reference"` instead of inheriting the more permissive API defaults.
- The API reference/OpenAPI exposes the older path `/accounts/{account_id}/browser-rendering/crawl` alongside a numeric cursor schema. The current Quick Actions page documents `browser-run/crawl` and also shows a numeric cursor. The implementation follows the current Browser Run path and numeric cursor type; the endpoint-path discrepancy is unverified against a live API.
- [Browser Run limits](https://developers.cloudflare.com/browser-run/limits/) (modified 2026-11-28): Workers Free allows 5 crawl jobs/day and up to 100 pages per crawl. That published limit does not prove this account's available quota or current usage.
- [Browser Run pricing](https://developers.cloudflare.com/browser-run/pricing/) (modified 2026-11-20): browser-hour pricing is plan dependent. The crawl page additionally says `render:false` runs on Workers, is unbilled during beta, and will use Workers pricing after beta. Actual plan, beta/billing status, remaining quota, and per-job cost are unknown.
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [limits](https://developers.cloudflare.com/workers/platform/limits/): published Free limits include 100,000 requests/day, 10 ms CPU/invocation and 128 MB memory. Those are published ceilings, not measurements or account-specific budget evidence.
- [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/) and [pricing](https://developers.cloudflare.com/workflows/reference/pricing/): documented Free ceilings include 3,000 steps/day, 10 ms CPU per invocation, 1 MiB event/result payload and 100 MB persisted state. Workflows are not used in this harness.
- [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) and [pricing](https://developers.cloudflare.com/r2/pricing/): Standard free allowance is 10 GB-month, 1M Class A and 10M Class B operations/month; excess rates apply. No R2 bucket was inspected or written.
- [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/): Workers can use `ctx.access` when Access is enabled in front of the Worker. Local tests simulate this context; no Access app or policy was configured.

The prior Phase 1 read-only account/token preflight observation was HTTP 401 (`Invalid API Token`). It was not repeated for this correction. The account plan, Browser Run usage/quota, and token permissions remain **NOT_VERIFIED**. No crawl submission was attempted.

The Browser Run options constrain discovered/followed links; they are not proof of DNS, redirect, subresource, or egress isolation. Post-fetch URL checks cannot prevent an unsafe request already made by a managed provider. No current official guarantee establishing those safety properties was verified. The scope check in this harness is defense-in-depth and is **not** an SSRF boundary. Live fetching remains disabled until the required network isolation properties are established with evidence, and plan/quota, billing exposure, and token authorization are independently verified. Owner risk acceptance or use of another Cloudflare account does not substitute for required network-safety evidence.

## Quality and residual risk

Fixture content exercises a heading, code block, table, note, and list. These are synthetic positive controls only. Live Markdown quality for headings, code-language annotations, tables, links, lists, warning/note fidelity, and navigation noise is **NOT_OBSERVED**; the source page's actual structures and fidelity were not compared.

The ZIP is generated in local Node memory using uncompressed entries and a fixed DOS timestamp. It is not a Worker benchmark. This implementation is intentionally capped at 20 documents, 8 MiB bundle entries before ZIP, and 20 MiB expanded ZIP content. The R2 download handler checks the Access-provided identity and owner email, but its Cloudflare routing, R2 binding, cache policy, and alternate-origin bypass resistance are not deployed or verified.

## Owner approval needed to continue live proof

1. Verify actual Workers plan, current Browser Run usage/quota, and any `render:false` billing exposure.
2. Establish, with provider guarantees and appropriate evidence, managed crawl DNS/redirect/subresource/egress isolation for the approved target; risk acceptance or account substitution is insufficient.
3. Authorize a Cloudflare API token with minimum read-only preflight and Browser Run create/read permissions through an approved secret mechanism. Do not send credentials in chat, Git, or logs.
4. Separately authorize any R2 bucket/Worker creation or changes, secret/binding configuration, deployment, one crawl submission, and browser download test. None of those actions is included in this correction.

## Phase 1-D — reservation gate and runtime diagnostics (offline candidate)

Phase 1-C evidence: [PR #6, Owner logs and ZIP identity](https://github.com/yohi/scribe/pull/6#issuecomment-7250137263). The direct S3 experiment showed one winner, but the Function Runtime race returned two HTTP 200 PUTs for one key. Native storage atomicity is **NOT_PROVEN**; Network Safety returned 503, root cause UNKNOWN.

This candidate adds a permanent PostgreSQL receipt keyed by bucket/object key, no reissue after ambiguous failures, a read-before-PUT collision check, conditional PUT as defense in depth, and hash-verified publication/readback against the receipt. All Function artifact writes use the new `probes/phase1/reserved-v1/` namespace; the earlier fixture and probe objects are retained unchanged. The old deployment is not modified. A successful application reservation race does not prove native storage atomicity; other writers with raw bucket access are outside this guarantee and must not write into the reserved namespace. No automatic recovery or receipt deletion. SDK maxAttempts=1. Receipt attempts count against the existing DB row budget; actual adapter operations count against PUT/GET budgets. The new schema is prepared only and has not been applied.

The fixed runtime probe records static stage labels and returns sanitized failure classifications, without arbitrary messages or credentials. The transport snapshots TLS/peer evidence before reading the response body; the probe rejects non-success/partial HTTP responses without following redirects. This is not a live network safety proof. No live crawl route, alternate provider, new dependency, or scope expansion.

Validation in this task: 5/5 reservation unit tests on Node v22.16.0 with deterministic SQL and deliberately unsafe storage doubles. The full dependency-backed suite, Node 24, real PostgreSQL reservation and Neon TLS/runtime checks have not been executed in this environment. Prior 77/77 results apply to the earlier HEAD only. Deployment cap remains 3/3 consumed; no schema application, deployment, invocation, live acquisition or paid fallback. A separately approved bounded runtime test is required before relying on the new gate or enabling acquisition.
