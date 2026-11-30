# Document Bundle v1 (proposed, not frozen)

## Current Phase 2 fixture format (not a frozen v1 implementation)

The offline Personal implementation emits immutable snapshot ZIPs containing
`manifest.json`, `SHA256SUMS`, `README.md`, `LICENSE`, `combined.md`, and
`documents/<id>.md`. It does not emit the proposed `changes.json` or optional
`llms.txt` files. The document ID is SHA-256 of the exact pinned GitHub source
URL; the document content digest is recorded separately. The ZIP's stored
`receipt.json` is kept privately beside the ZIP, not inside it, and authenticates
the exact bytes of every stored artifact. The manifest hash and object-receipt
hash are recorded in the committed snapshot row.

This shape is covered by offline fixtures and remains subject to schema
versioning/compatibility review. It is not evidence of a deployed download,
external-consumer compatibility, or operational retention.

## Layout
```text
manifest.json
SHA256SUMS
README.md
documents/<stable-id>.md
combined.md
changes.json
llms.txt
llms-full.txt
```
Required: manifest, SHA256SUMS, documents, README, combined.md and changes.json for MVP ZIP; llms files optional. Single Markdown is exact normalized page; combined Markdown and llms files are generated views with source boundaries, never authoritative originals. UTF-8; LF; no rewrite by LLM. Original relative links resolved against source URL where practical; preserve code and text. Use stable URL-derived IDs (SHA-256 of normalized canonical URL within source), not untrusted file names; retain original and final URL in metadata. Never collapse query/version variants without explicit canonicalization policy; fragments ignored for page identity, path case retained.

## Manifest example (illustrative placeholders, not a real bundle)
```json
{
  "schema_version": "1.0",
  "source_id": "opencode",
  "source_url": "https://opencode.ai/docs/",
  "snapshot_id": "example-snapshot",
  "parent_snapshot_id": null,
  "created_at": "2026-11-29T00:00:00Z",
  "coverage": {
    "status": "complete_within_declared_scope",
    "mode": "full",
    "scope": "https://opencode.ai/docs/**",
    "page_limit": 100,
    "limit_hit": false,
    "unresolved_count": 0
  },
  "documents": [
    {
      "id": "example-stable-id",
      "path": "documents/example-stable-id.md",
      "source_url": "https://opencode.ai/docs/plugins/",
      "final_url": "https://opencode.ai/docs/plugins/",
      "fetched_at": "2026-11-29T00:00:00Z",
      "source_modified_at": null,
      "content_sha256": "<64 lowercase hex>",
      "size_bytes": 123,
      "provider": "cloudflare-browser-run",
      "converter_version": null,
      "rights_status": "unknown",
      "warnings": []
    }
  ]
}
```
Final schema must also include pinned collection config, scope and effective constraints, provider/config identity, counts and outcome summary, prior full discovery basis, unresolved observations and coverage explanation. Unknown converter version or source modification time remains null, not invented. UTC ISO 8601. A complete scope means all discovered eligible pages processed within declared constraints, not proof every page on a site exists in index. Limit hit, failed eligible pages or unknown pagination prevents complete status. Partial results may be retained privately as diagnostics, not served as latest-complete.

## Integrity and identity
SHA256SUMS hashes exact bytes of every other regular file in bundle, including manifest, sorted by path; never self-hash. SHA-256 of the finished ZIP and byte size stored externally in snapshot metadata, exposed by API; integrity is not authenticity. Document body hashes independent of observation timestamp. Deterministic file ordering and fixed ZIP entry timestamps; persist exported bytes rather than rely on recompression for identity. No overwrite at same immutable snapshot ID. Publish only after verification. No absolute paths, traversal, symlinks or duplicate archive paths; bound expanded bytes and counts. Use safe filename and Content-Disposition for downloads.

## Change feed
changes.json references parent and current snapshot, sorted entries with id, kind (added/modified/removed/unchanged/uncertain), prior/new digest when applicable, observation time and evidence for removal. Missing incremental results are not removed. Content changes separate from metadata-only observations. Consumers must verify schema, digests and coverage, apply idempotently by snapshot/source ID and preserve their own authorization. Unknown schema major version fails closed; minor compatibility defined before first release.

## Consumer behavior
Nexus: index Markdown and provenance; update changed documents, delete only confirmed removals. ChronosGraph: use snapshots and evidence as temporal inputs, semantic extraction consumer-owned. Agent Compass: use source-linked documents as candidates, not automatically adopted guidance. No implicit installation, instructions or write authorization. Integration is optional; actual APIs and compatibility unverified.
