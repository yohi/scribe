# Requirements (initial design proposal)

## Implementation status (2026-11-30)

The repository now contains an offline-tested Personal flow for explicitly
registered GitHub repositories: owner-authenticated source management,
separate permission/rights confirmation, manually triggered bounded acquisition,
immutable private snapshots, and document/combined/manifest/ZIP routes. This is
implementation evidence only. No Cloudflare Worker or Neon Function has been
deployed, no database schema has been applied, and no live acquisition or
browser download has been performed. The wider HTTP(S) crawler, daily scheduler,
incremental reconciliation, freshness guarantees, and public library described
below remain planned. Acceptance criteria are not met merely by passing
fixtures; see [Phase 1 results](PHASE1_RESULTS.md) for the exact offline/live
boundary and required Owner checkpoint.

## Purpose
Replace the useful acquisition portion of Cursor @Docs with an independent, continuously refreshed document library. Scribe preserves source material rather than generating semantic knowledge or agent instructions.

## Actors and product boundaries
Owner: authenticated single-user management in MVP. Consumer: authorized read/download; external integration is pull-based. Public reader: only explicitly published, rights-cleared snapshots in later Public Library. No public write, anonymous crawl, arbitrary remote upload, multi-tenant billing or automatic publication in MVP.

## Functional requirements
- R01 Register HTTP(S) source with stable ID, entry URL, scope (single page or explicit subtree; whole host opt-in), include/exclude rules, language/version filter, page/depth/byte/time ceilings and provider selection. Default same origin and bounded path.
- R02 Discover links/sitemap and optionally native Markdown/llms.txt. Respect robots, content signals and access restrictions. No login/cookie injection or restriction bypass.
- R03 Acquire content asynchronously, preserve headings, fenced code, tables, lists and source links to the extent supported; do not synthesize missing text. Record converter identity and extraction warnings. Prefer existing official Markdown when enabled and validated; no LLM requirement.
- R04 Browse sources, documents, job state and freshness; download single Markdown, combined Markdown, ZIP and manifest from a consistent snapshot. Optional generated llms.txt/llms-full.txt; label as Scribe-generated.
- R05 Automatic daily sync, configurable local time/timezone (IANA, default Asia/Tokyo); manual sync and weekly full reconciliation. Scheduler may run late; expose actual start/end. Incremental sync is an optimization, not evidence of complete discovery.
- R06 Detect new/modified/unchanged/missing/failed separately; never delete a page just because a job failed or omitted it. Preserve immutable historical versions and last usable complete snapshot. Expose partial and stale data explicitly.
- R07 Store original/final URL, observation time, content digest, provenance, collection limits, errors, coverage and publication rights status. Retention configurable; garbage collection preserves referenced data and protected snapshots.
- R08 Cloudflare-first authenticated Web UI and versioned REST API. CLI/MCP, local MarkItDown, self-hosted Docker, Nexus/ChronosGraph/Agent Compass importers planned; no dependency on these for MVP.
- R09 Private by default; separate publication authorization and license checks for Public Library. No cross-scope data access or public credentials.
- R10 Free-tier-first with persistent per-source and global budgets, conservative reservation and no automatic paid fallback. Unknown/exhausted budget stops new provider jobs. No claim of guaranteed zero invoice.
- R11 Provide stable latest and immutable snapshot references, schema version, exact artifact hash and status; users can retrieve a fixed snapshot after later synchronization.

## Acceptance for first usable MVP
| ID | Evidence |
| --- | --- |
| AC01 | Bounded approved source yields Markdown; navigation noise, code and tables inspected on representative pages; limitations reported. |
| AC02 | Actual authenticated download of single/combined Markdown and ZIP; verify manifest and file digests, report browser retrieval separately from storage creation. |
| AC03 | Scheduled run and manual run tested; duplicate dispatch does not publish duplicate/competing snapshots. |
| AC04 | Fixtures demonstrate changed/new/unchanged pages and a full reconciliation; omitted/failed pages cannot be falsely deleted. |
| AC05 | Interrupted crawl, pagination, quota, conversion or upload failures preserve last complete latest pointer; partial status visible. |
| AC06 | Security tests reject forbidden destination/redirect, scope escape, unauthorized read/write and unsafe preview/ZIP paths; managed-provider network guarantees explicitly assessed. |
| AC07 | Budget limits and no-paid-fallback exercised; free-tier CPU/size constraints tested for agreed workload. |
| AC08 | Snapshot ID and exact exported bytes remain stable across later sync; external consumers can read manifest without installing other projects. |

No release claim until applicable acceptance is evidenced; no requirement to build every optional adapter. Open decisions: exact budget and retention defaults, provider scope guarantees, ZIP execution strategy, public rights policy, adapter API compatibility. See roadmap.

Current Phase 2 fixture coverage does not satisfy AC01–AC08 as operational
acceptance: it verifies local contracts and synthetic GitHub responses only.
