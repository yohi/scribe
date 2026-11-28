import type { CollectedCrawl } from "./crawl.ts";
import { normalizeMarkdown } from "./url.ts";

export interface BundlePage {
  sourceUrl: string;
  finalUrl: string;
  markdown: string;
}

export interface BundleInput {
  sourceUrl: string;
  scope: string;
  createdAt: string;
  provider: string;
  snapshotIdentity: string;
  pageLimit: number;
  records: BundlePage[];
  warnings: string[];
  failures?: Array<{ url: string; reason: string }>;
  coverage?: CollectedCrawl["coverage"];
}

export interface BuiltBundle {
  files: Map<string, Uint8Array>;
  sizeBytes: number;
  sha256: string;
}

const encoder = new TextEncoder();

export async function buildBundle(input: BundleInput): Promise<BuiltBundle> {
  if (!Number.isInteger(input.pageLimit) || input.pageLimit < 1 || input.pageLimit > 20) {
    throw new Error("bundle page limit must be between 1 and 20");
  }
  if (input.records.length > input.pageLimit) throw new Error("bundle exceeds declared page limit");
  if (!Number.isFinite(Date.parse(input.createdAt))) throw new Error("invalid bundle creation timestamp");

  const files = new Map<string, Uint8Array>();
  const documents: Array<Record<string, unknown>> = [];
  const combined: string[] = [];
  const seenUrls = new Set<string>();
  for (const record of input.records) {
    const sourceUrl = record.sourceUrl;
    const finalUrl = record.finalUrl;
    const markdown = record.markdown;
    if (!sourceUrl || !finalUrl || seenUrls.has(sourceUrl)) throw new Error("bundle contains missing or duplicate page URL");
    seenUrls.add(sourceUrl);
    const body = encoder.encode(normalizeMarkdown(markdown));
    const id = await sha256(encoder.encode(sourceUrl));
    const path = `documents/${id}.md`;
    files.set(path, body);
    documents.push({
      id,
      path,
      source_url: sourceUrl,
      final_url: finalUrl,
      fetched_at: input.createdAt,
      source_modified_at: null,
      content_sha256: await sha256(body),
      size_bytes: body.byteLength,
      provider: input.provider,
      converter_version: null,
      rights_status: "unknown",
      warnings: [],
    });
    combined.push(`<!-- Source: ${sourceUrl} -->\n\n${new TextDecoder().decode(body).trimEnd()}`);
  }

  const coverage = input.coverage ?? {
    status: "complete_within_declared_scope" as const,
    limitHit: false,
    duplicateCount: 0,
    rejectedCount: 0,
    totalDiscovered: input.records.length,
    unresolvedCount: input.failures?.length ?? 0,
    paginationComplete: true,
    explanation: "Fixture coverage only; this is not proof of site-wide completeness.",
  };
  const coverageStatus = coverage.status === "complete_within_declared_scope" &&
    !coverage.limitHit && coverage.unresolvedCount === 0
    ? "complete_within_declared_scope"
    : "partial";
  const manifest = {
    schema_version: "1.0",
    source_id: "opencode",
    source_url: input.sourceUrl,
    snapshot_id: input.snapshotIdentity,
    parent_snapshot_id: null,
    created_at: input.createdAt,
    provider: { name: input.provider, config_identity: "phase1-bounded-v1" },
    collection: {
      scope: input.scope,
      max_pages: input.pageLimit,
      render: false,
      format: "markdown",
      crawl_purposes: ["search"],
      content_use: "reference",
      external_links: false,
      subdomains: false,
    },
    coverage: {
      status: coverageStatus,
      mode: "bounded_full",
      scope: input.scope,
      page_limit: input.pageLimit,
      limit_hit: coverage.limitHit,
      pagination_complete: coverage.paginationComplete,
      discovered_count: coverage.totalDiscovered,
      acquired_count: documents.length,
      duplicate_count: coverage.duplicateCount,
      rejected_count: coverage.rejectedCount,
      unresolved_count: coverage.unresolvedCount,
      explanation: coverage.explanation,
    },
    documents,
    failures: input.failures ?? [],
    warnings: input.warnings,
  };
  files.set("manifest.json", encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));
  files.set("README.md", encoder.encode(`# Scribe Document Bundle\n\nSnapshot: \`${input.snapshotIdentity}\`\n\nSource: ${input.sourceUrl}\n\nCoverage: **${coverageStatus}** — ${coverage.explanation}\n\nRights status: unknown; bundle is private and not cleared for redistribution.\n`));
  files.set("combined.md", encoder.encode(`${combined.join("\n\n---\n\n")}\n`));
  files.set("changes.json", encoder.encode(`${JSON.stringify({
    schema_version: "1.0",
    parent_snapshot_id: null,
    snapshot_id: input.snapshotIdentity,
    changes: documents.map((document) => ({
      id: document.id,
      kind: "added",
      new_digest: document.content_sha256,
      observed_at: input.createdAt,
    })),
  }, null, 2)}\n`));
  const sortedFiles = [...files.entries()].sort(([a], [b]) => comparePath(a, b));
  const checksums = await Promise.all(sortedFiles.map(async ([path, bytes]) => `${await sha256(bytes)}  ${path}`));
  files.set("SHA256SUMS", encoder.encode(`${checksums.join("\n")}\n`));
  const entries = [...files.entries()].sort(([a], [b]) => comparePath(a, b));
  const sizeBytes = entries.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0);
  const sha256sum = await sha256(await concatenate(entries.map(([, bytes]) => bytes)));
  return { files, sizeBytes, sha256: sha256sum };
}

export async function verifyBundle(files: Map<string, Uint8Array>): Promise<boolean> {
  const sums = files.get("SHA256SUMS");
  if (!sums || !files.has("manifest.json")) return false;
  const lines = new TextDecoder().decode(sums).trimEnd().split("\n");
  const listed = new Set<string>();
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._/-]+)$/.exec(line);
    if (!match || !isSafeBundlePath(match[2]) || listed.has(match[2])) return false;
    listed.add(match[2]);
    const bytes = files.get(match[2]);
    if (!bytes || await sha256(bytes) !== match[1]) return false;
  }
  return listed.size === files.size - 1 && [...files.keys()].every((path) => path === "SHA256SUMS" || listed.has(path));
}

export function isSafeBundlePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  const segments = path.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
    !/^[A-Za-z]:/.test(path);
}

function comparePath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function concatenate(parts: Uint8Array[]): Promise<Uint8Array> {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
