# Roadmap (proposed)

## Phase 0 — Design
Deliver this docs-only proposal. Stop at Draft PR; Owner decides acceptance and next task. No deployment, integration writes, implementation or paid execution. This PR is not evidence of operational feasibility.

## Phase 1 — Bounded feasibility
After Owner authorization, test Browser Run for one approved OpenCode docs subtree with explicit limits (proposed 20 pages, render=false, one job, no paid fallback; actual bounds require confirmation), or fixtures when live access is not authorized. Check scope/redirect assurances, page outcomes, pagination, representative code/table fidelity, actual plan/usage and export size/CPU. Test a real download path. Produce a small feasibility result, not an elaborate review cycle. If managed arbitrary URL safety or free-tier ZIP fails, restrict or choose local path; do not upgrade automatically. Stop at Owner checkpoint.

## Phase 2 — Personal MVP
Implement authenticated Workers UI/API, provider abstraction, D1 registry/job state, private R2 content and exports, bounded crawl and single/combined Markdown/ZIP downloads. Build deterministic tests using fixtures, verify auth and bundle integrity. Initial source registration restricted until security gate is established.

## Phase 3 — Automated freshness (required for first usable release)
Implement per-source schedule, daily incremental and weekly full reconciliation, immutable snapshots, latest pointer, freshness/error visibility, idempotent dispatch, budgets and retention. Exercise failure and recovery and actual scheduled run in approved environment. First usable MVP requires AC01–AC08 in REQUIREMENTS.md. Document unsupported cases and residual risks, release only with Owner decision. No public library or adapters needed for completion.

## Phase 4+ — Optional, not automatic
Public Library (rights-cleared read-only), local Docker/MarkItDown and native Markdown acquisition, MCP/CLI, Nexus/ChronosGraph/Agent Compass consumers. Prioritize by actual usage. Public Library and Self-hosted OSS are agreed product direction but not immediate MVP runtime dependencies. Prefer pull-based bundles over bespoke writes. No semantic knowledge adoption in Scribe.

## Decisions awaiting evidence
- Account plan, actual Browser Run quotas, storage and workflow budget; no promise of zero cost.
- Managed network/redirect guarantees, exact conversion fidelity, ZIP streaming/CPU, snapshot capacity.
- Exact source defaults and retention (90 days is candidate), deletion evidence and quota policy.
- Adapter compatibility and license/publication eligibility per source.
- Technology choices Hono, UI design and MarkItDown local adapter are proposals pending bounded implementation.

Avoid repeated reviews and procedural work without measurable value. Do not automatically start a next phase, deploy, merge or release; Owner decides based on demonstrated capability and risk.
