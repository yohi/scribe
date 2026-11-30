# Roadmap (proposed)

## Phase 0 — Design (historical)
The initial docs-only proposal is retained as product context. It was followed by Phase 1 feasibility work and the Phase 2 implementation described below; the original D1/R2/Browser Run choices were not deployed.

## Phase 1 — Bounded feasibility
The Phase 1 fixture harness and operational reservation experiment are recorded in [PHASE1_RESULTS.md](PHASE1_RESULTS.md). Its evidence is limited to offline tests; live crawl remains disabled. Phase 1 source/evidence, reservations, and objects are preserved. The code baseline for this Phase 2 branch differs from the recorded Phase 1 evidence HEAD; see the verification record.

## Phase 2 — Personal MVP (offline implementation)
The current implementation uses Cloudflare Workers + Access as the edge and
Neon Functions (Node.js 24), PostgreSQL, and private Neon Object Storage for the
backend. It supports explicitly registered GitHub sources, separate Owner
permission/rights confirmation, manual bounded refresh, immutable snapshots,
and private document/combined Markdown/manifest/ZIP routes. Tests use fixture
SQL, object storage, and GitHub responses. There is no Cron, daily sync, public
library, arbitrary URL acquisition, or paid fallback. This phase is not deployed
or live-verified; schema application and cloud changes require a separate Owner
decision.

## Phase 3 — Automated freshness (required for first usable release)
Implement per-source schedule, daily incremental and weekly full reconciliation, immutable snapshots, latest pointer, freshness/error visibility, idempotent dispatch, budgets and retention. Exercise failure and recovery and actual scheduled run in approved environment. First usable MVP requires AC01–AC08 in REQUIREMENTS.md. Document unsupported cases and residual risks, release only with Owner decision. No public library or adapters needed for completion.

## Phase 4+ — Optional, not automatic
Public Library (rights-cleared read-only), local Docker/MarkItDown and native Markdown acquisition, MCP/CLI, Nexus/ChronosGraph/Agent Compass consumers. Prioritize by actual usage. Public Library and Self-hosted OSS are agreed product direction but not immediate MVP runtime dependencies. Prefer pull-based bundles over bespoke writes. No semantic knowledge adoption in Scribe.

## Decisions awaiting evidence
- Cloudflare/Neon account plans, quotas, storage and runtime budgets; no promise of zero cost.
- Managed network/redirect guarantees, exact conversion fidelity, ZIP streaming/CPU, snapshot capacity.
- Exact source defaults and retention (90 days is candidate), deletion evidence and quota policy.
- Adapter compatibility and license/publication eligibility per source.
- Technology choices Hono, UI design and MarkItDown local adapter are proposals pending bounded implementation.

Avoid repeated reviews and procedural work without measurable value. Do not automatically start a next phase, deploy, merge or release; Owner decides based on demonstrated capability and risk.
