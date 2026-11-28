# Phase 1 bounded feasibility result

**Result: LIMITED (offline fixture path only).** This is a feasibility harness, not the Personal MVP. No live crawl, Cloudflare deployment, R2 write, or browser download was performed.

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
| Offline tests | PASS: 16 tests |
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
| Cloudflare Browser Run jobs | 0 |
| Acquired live pages | 0 |
| Cloudflare Worker execution | NOT_RUN |
| R2 storage | NOT_RUN |
| Authenticated HTTP download from Cloudflare | NOT_RUN |
| Actual browser download | NOT_VERIFIED |

Local fixture artifact measurement (synthetic content, generated outside the repository):

- Bundle entries: **4,476 bytes**
- Concatenated sorted bundle SHA-256 (excluding ZIP container identity): `7a93d7d119752a99a602acc592543cf4767900f46b9b0fdc60d3e4e7abc6a21c`
- ZIP: **5,448 bytes**
- ZIP SHA-256: `61663f210d50fadb4efcf3064a111dab15cd65709f9bc3b3dfd35e8d0b6f1c06`

These are local Node measurements, not Workers measurements. No Cloudflare usage or actual cost was incurred by a Cloudflare crawl, Worker, or R2 operation (none was run); this is not a zero-cost guarantee.

## Cloudflare preflight

Official documentation was checked on 2026-11-29:

- [Browser Run `/crawl`](https://developers.cloudflare.com/browser-run/quick-actions/crawl-endpoint/) (modified 2026-11-03): POST `https://api.cloudflare.com/client/v4/accounts/{account_id}/browser-run/crawl`, GET the same path with `/{job_id}`, `?limit=1` for lightweight status, `cursor` for paginated records, and optional `limit`/`status`. Job states documented include `running`, `completed`, `errored`, `cancelled_due_to_timeout`, `cancelled_due_to_limits`, and `cancelled_by_user`; results expire after 14 days. The request supports `limit`, `depth`, `formats: ["markdown"]`, `render: false`, `options.includePatterns`, `includeExternalLinks`, `includeSubdomains`, `crawlPurposes`, and `contentUse`. This harness pins `crawlPurposes: ["search"]` and `contentUse: "reference"` instead of inheriting the more permissive API defaults.
- The API reference/OpenAPI currently also exposes the older path `/accounts/{account_id}/browser-rendering/crawl` and numeric cursor schema. This differs from the current Quick Actions page, which documents `browser-run/crawl` and a string cursor. The implementation follows the current Browser Run Quick Actions page; this API-reference discrepancy is unverified against a live API.
- [Browser Run limits](https://developers.cloudflare.com/browser-run/limits/) (modified 2026-11-28): Workers Free allows 5 crawl jobs/day and up to 100 pages per crawl. That published limit does not prove this account's available quota or current usage.
- [Browser Run pricing](https://developers.cloudflare.com/browser-run/pricing/) (modified 2026-11-20): browser-hour pricing is plan dependent. The crawl page additionally says `render:false` runs on Workers, is unbilled during beta, and will use Workers pricing after beta. Actual plan, beta/billing status, remaining quota, and per-job cost are unknown.
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [limits](https://developers.cloudflare.com/workers/platform/limits/): published Free limits include 100,000 requests/day, 10 ms CPU/invocation and 128 MB memory. Those are published ceilings, not measurements or account-specific budget evidence.
- [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/) and [pricing](https://developers.cloudflare.com/workflows/reference/pricing/): documented Free ceilings include 3,000 steps/day, 10 ms CPU per invocation, 1 MiB event/result payload and 100 MB persisted state. Workflows are not used in this harness.
- [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) and [pricing](https://developers.cloudflare.com/r2/pricing/): Standard free allowance is 10 GB-month, 1M Class A and 10M Class B operations/month; excess rates apply. No R2 bucket was inspected or written.
- [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/): Workers can use `ctx.access` when Access is enabled in front of the Worker. Local tests simulate this context; no Access app or policy was configured.

The connected Cloudflare API call for read-only account/token preflight returned HTTP 401 (`Invalid API Token`). The account plan, Browser Run usage/quota, and token permissions therefore remain **NOT_VERIFIED**. No crawl submission was attempted.

The Browser Run options constrain discovered/followed links; they are not proof of DNS, redirect, subresource, or egress isolation. Post-fetch URL checks cannot prevent an unsafe request already made by a managed provider. No current official guarantee establishing those safety properties was verified. The scope check in this harness is defense-in-depth and is **not** an SSRF boundary. Live fetching remains disabled until the owner verifies network safety, account plan/quota, billing exposure, and an authorized usable token.

## Quality and residual risk

Fixture content exercises a heading, code block, table, note, and list. These are synthetic positive controls only. Live Markdown quality for headings, code-language annotations, tables, links, lists, warning/note fidelity, and navigation noise is **NOT_OBSERVED**; the source page's actual structures and fidelity were not compared.

The ZIP is generated in local Node memory using uncompressed entries and a fixed DOS timestamp. It is not a Worker benchmark. This implementation is intentionally capped at 20 documents and 20 MiB expanded ZIP content. The R2 download handler checks the Access-provided identity and owner email, but its Cloudflare routing, R2 binding, cache policy, and alternate-origin bypass resistance are not deployed or verified.

## Owner approval needed to continue live proof

1. Authorize a Cloudflare API token with the required read-only preflight permissions and Browser Run create/read permissions; provide the credential only through an approved secret mechanism, never Git or logs.
2. Verify actual Workers plan, current Browser Run usage/quota, and any `render:false` billing exposure for the account.
3. Establish managed crawl DNS/redirect/subresource safety or explicitly accept the remaining risk for this fixed OpenCode scope.
4. Separately authorize any R2 bucket/Worker creation or changes, secret/binding configuration, deployment, one crawl submission, and browser download test. No such actions are included in this result.
