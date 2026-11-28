# Scribe

Living documentation for humans and AI agents.

Scribe acquires, normalizes, synchronizes and distributes external documentation as portable, versioned knowledge assets.

外部技術文書をURLから収集し、Markdownに変換し、指定日時に自動更新する独立したOSSを目指す。最新版と固定Snapshotを人間・AIの双方に提供する。

**Status: Phase 1 offline feasibility harness implemented; not an MVP.** No hosted service, production runtime, or cost guarantee is established.

Phase 1 feasibility harness (fixture-only result): [docs/PHASE1_RESULTS.md](docs/PHASE1_RESULTS.md). This does not change the product/MVP status.

## Product scope

- Personal: authenticated owner registers sources, synchronizes and downloads.
- Self-hosted OSS: independently deployable local edition (planned).
- Public Library: read-only access to explicitly approved, redistributable collections (planned).
- No anonymous arbitrary-URL conversion service.
- Markdown, combined Markdown, ZIP and machine-readable manifest; optional llms.txt exports.
- Daily-by-default synchronization with per-source schedules; version history and freshness.
- Cloudflare-first MVP; optional local Microsoft MarkItDown provider.
- No LLM required for collection, conversion, synchronization or packaging.
- Optional consumer integrations: Nexus, ChronosGraph and Agent Compass. None is required.

## Design

| Document | Purpose |
| --- | --- |
| [Requirements](docs/REQUIREMENTS.md) | Product contract, acceptance criteria |
| [Architecture](docs/ARCHITECTURE.md) | Cloudflare-first pipeline, synchronization and provider boundaries |
| [Document Bundle](docs/DOCUMENT_BUNDLE.md) | Portable versioned interchange |
| [Security](docs/SECURITY.md) | Network, authorization, publication and spend boundaries |
| [Roadmap](docs/ROADMAP.md) | Bounded implementation milestones |
| [AGENTS.md](AGENTS.md) | Contributor constraints |

Initial target: collect an explicitly bounded OpenCode documentation subtree and download a verified Markdown ZIP; demonstrate daily synchronization and safe preservation of the previous snapshot under failure before calling the MVP ready.

License: see [LICENSE](LICENSE). This license applies to Scribe code, not automatically to third-party collected content.
