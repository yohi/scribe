# Security and operational boundaries (proposal)

## Trust and authorization
Single authenticated owner for management. Enforce Cloudflare Access JWT issuer/audience/signature/expiry and owner allowlist at origin; do not rely solely on edge route or untrusted headers. Deny unauthenticated origin/alternate routes, apply CSRF/origin checks for cookie writes, no permissive CORS. Separate public read-only route and publication policy; prevent enumeration and cache leaks. R2 private, no direct public object URLs for private artifacts. Scoped Browser Run token in secret binding; D1/R2 bindings least privilege, no credential logs, no secrets in source. Audit actions without sensitive URL query/body disclosure. No third-party write on import.

## Fetch boundary (SSRF)
Allow only http/https public destinations, default HTTPS; deny userinfo, unusual ports, IP literals by default, local/internal names, private/reserved/link-local/loopback/multicast addresses incl IPv6/mapped, cloud metadata, malformed encodings and ambiguous hosts. Canonicalize host/IDNA and paths, enforce same-origin and segment-bounded path on each request/redirect, not substring matching. For local provider validate all DNS answers and pin actual connection to verified public IP (TLS hostname verification intact); revalidate redirects; no proxy environment bypass, credentials or cookies. Apply egress isolation including browser subrequests, WebSocket and redirects; fail closed if not enforceable. Limit resources and time; no file:// or internal access.
Managed provider: request scope flags are not proof of actual DNS/redirect/subresource isolation. Establish provider guarantee and test approved safe cases before arbitrary URL mode; until then keep live acquisition restricted to explicitly approved sources and disable unproven modes. Post-fetch URL validation prevents publication but cannot prevent an already made unsafe network request; do not treat it as SSRF mitigation. If adequate control cannot be proven, use controlled local/static fetching or leave the affected feature disabled.

## Content and availability
Respect robots.txt, content signals, terms and rate limits; never bypass authentication or anti-bot restrictions. Bound jobs/day, concurrent jobs, depth, pages, response/decoded bytes, total bytes, retries, duration, pagination, storage and export size. Decompression and archive traversal safeguards. Isolate parser/browser, no script execution by default. Treat content as untrusted data, no agent instruction adoption. Escape/sanitize previews, disallow raw HTML, scripts, unsafe links and remote embeds by default; CSP; downloads as attachment with nosniff. No executable plugin or shell from fetched data.

## Spend control
Owner configures conservative budget per provider and global across all jobs; reserve before dispatch, reconcile known consumption, retain uncertainty and stop when limits or usage unknown. Provider quotas and application counters are different; no implicit Paid fallback, plan upgrades, billing changes or free-cost guarantees. R2 overage and workflow steps/storage may bill; monitor actual account plan/usage separately. Public downloads need rate/size limits before exposure. No retry of ambiguous submission without reconciliation. Owner approval for live tests including bounded cost. Free-plan limits and actual available quotas are open feasibility checks.

## Publication and data integrity
Accessibility is not redistribution permission. Private by default, record source license/terms, attribution and allowed use; public only with explicit rights evidence and Owner approval for exact snapshot/collection policy. Unknown/restricted rights block publication, not necessarily authorized private retrieval. No automatic expansion of approved scope. Provide takedown/revocation path, avoid personal data and secrets. Preserve notices and distinguish Scribe license from third-party text. Public latest updates only under explicit bounded publication policy and rights recheck; otherwise pin approved snapshot.

Immutable object keys and manifest hash verification before pointer promotion; authorization checked on every route. No partial/failed snapshot promoted; previous good snapshot remains. Retention avoids deleting references, use grace and protected pins. Backup/restore strategy and security tests required before production reliance. No claim of completed threat testing.

Reference: [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/quick-actions/crawl-endpoint/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

## Phase 2 Personal offline security boundary

The implemented Worker validates the Access assertion before UI/API responses
and allowlists API methods and paths. It pins proxy destinations to the
configured HTTPS Neon hostname; no request-supplied URL is used. The Worker
removes browser cookies and authorization/identity headers, injects a separate
service token and the fixed Owner identity, and returns private no-store
responses without `Set-Cookie`. Access JWT verification keys are fetched from
the configured Cloudflare Access issuer with a bounded in-memory JWKS cache.

The Neon Function validates the service bearer credential and exact configured
Owner identity before body parsing or database access. Browser preview does not
interpret Markdown; it assigns content to `textContent` inside `<pre>`. The app
uses same-origin scripts and API calls, restrictive CSP, `nosniff`, and no
remote resources. Permission and rights are separate from registration, and
latest promotion requires a complete compatible snapshot and a committed
hash-verified receipt.

These are code-level and fixture-test claims only. Neither Cloudflare Access
routing nor the Worker, Neon Function, database schema, Object Storage, runtime
network behavior, secret bindings, alternate-origin resistance, browser
download, or account-level quotas have been deployed or verified. Do not treat
offline tests or `cf build` as a live security assessment. All cloud changes and
live acquisition remain blocked pending explicit Owner approval.
