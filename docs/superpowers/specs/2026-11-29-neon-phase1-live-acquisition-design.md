# Phase 1-E: Fixed-Commit GitHub Document Acquisition

## Intent and scope

Complete the previously blocked Phase 1-E proof using OpenCode's MIT-licensed
GitHub source, not the website. Acquire only `LICENSE` and these five files at
commit `1564bd56ea7e733e98f5a017aa9eb63d92e9f472`:
`services/site/src/docs/content/{index,agents,commands,config,mcp-servers}.mdx`.
The output is a verified Markdown Bundle and ZIP in the existing private Neon
bucket, available only through the existing authenticated download boundary.

## Chosen approach

Add a GitHub-only fixed-scope provider and coordinator. Reuse the pinned HTTPS
transport, existing bundle/ZIP contracts, reserved storage, and authenticated
Function routes where safe. Add a separate Postgres consume-once authorization
and fixed-identity Job adapter over the existing tables: bind provider,
repository, commit, exact file set (including LICENSE), page limit, Job ID, and
artifact key. Do not loosen or route GitHub identity through the OpenCode Web
URL validator or Web provider.

## Fixed policy and controls

- Fetch only the six exact `raw.githubusercontent.com` URLs constructed from
  the pinned commit. No branch lookup, API/search, recursive listing, clone,
  links, or retries.
- HTTPS only; verify public DNS answers, pin the address, verify TLS hostname
  and connected peer, reject all redirects, send no GitHub token/cookies/proxy,
  and reserve persistent HTTPS budget before each request. Enforce a local
  ceiling of seven requests and existing response/job/transfer/size deadlines.
- Fetch and verify the exact MIT `LICENSE` and copyright first; on missing,
  mismatched, oversized, or unsafe content, stop before document requests.
- Treat MDX as inert text. Convert only safe static Markdown constructs; retain
  unhandled MDX visibly and record warnings. Never execute JSX, JavaScript,
  imports, document instructions, or linked content.
- Include unchanged license text and provenance, original and converted SHA-256,
  per-file result, and coverage in the Bundle. License and documents must be
  listed in `SHA256SUMS` and pass `verifyBundle` before ZIP creation.
- Use distinct fixed Job `phase1e-opencode-github` and object key
  `probes/phase1/reserved-v1/opencode-github-phase1e.zip`; require existing
  durable reservation, no collision, readback/hash, committed receipt, and
  matching completed Job before download.
- Preserve the existing schema, Web scope, fixture/history, budgets, private
  storage, and no-store authenticated download. Never merge or publish content.

## Verification and stop conditions

Node.js 24; preserve the existing 90-test suite and add offline tests for scope,
authorization/provider separation and replay, redirects, HTTPS budget, license
gate, inert MDX and warnings, license-inclusive Bundle integrity, Job/artifact
binding, and download gating. No test performs external network access.

Confirm the approved Neon OAuth identity, Deployment 4, environment names,
private bucket, schema, and exact counters before any write. Keep the cumulative
ceilings: deployments 5/5 maximum, invocations 13/50 baseline, conservative
external HTTPS 3/10 baseline with at most 6 planned requests (7 local ceiling),
PUT 14/20, GET 20/30, DB rows 16/100, storage 20 MiB, transfer 100 MiB, and
additional spend $0. Stop before an operation if identity, policy, safety,
remaining budget, or no-additional-spend cannot be established. Deployment 5
may be attempted once only. Do not retry an ambiguous approval, deployment,
acquisition, or download.

## Explicit non-goals

No OpenCode website crawl, arbitrary URL/repository, generalized provider,
schema/infrastructure change, public publication, paid fallback, master merge,
independent review, or follow-on task. Stop at the Human Owner Checkpoint.
