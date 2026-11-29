import type { CollectedCrawl } from "./crawl.ts";
import { normalizeMarkdown } from "./url.ts";
import {
  MAX_BUNDLE_BYTES,
  MAX_CRAWL_PAGES,
  MAX_MARKDOWN_PAGE_BYTES,
  MAX_MARKDOWN_TOTAL_BYTES,
  utf8ByteLength,
} from "./limits.ts";

export interface BundlePage {
  sourceUrl: string;
  finalUrl: string;
  markdown: string;
  sourcePath?: string;
  originalSha256?: string;
  convertedSha256?: string;
  gitBlobSha1?: string;
  warnings?: string[];
}

export interface BundleSourceMetadata {
  provider: string;
  repository_url: string;
  commit_sha: string;
  source_paths: string[];
  license: {
    identity: string;
    source_path: string;
    source_url: string;
    sha256: string;
    git_blob_sha1: string;
  };
  acquired_at: string;
  success_count: number;
  failure_count: number;
  failed_files: Array<{ path: string; reason: string }>;
  conversion_warnings: string[];
  coverage: "complete" | "partial";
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
  coverage: CollectedCrawl["coverage"];
  sourceMetadata?: BundleSourceMetadata;
  supplementalFiles?: ReadonlyMap<string, Uint8Array>;
}

export interface BuiltBundle {
  files: Map<string, Uint8Array>;
  sizeBytes: number;
  sha256: string;
}

const encoder = new TextEncoder();

export async function buildBundle(input: BundleInput): Promise<BuiltBundle> {
  if (!Number.isInteger(input.pageLimit) || input.pageLimit < 1 || input.pageLimit > MAX_CRAWL_PAGES) {
    throw new Error(`bundle page limit must be between 1 and ${MAX_CRAWL_PAGES}`);
  }
  if (input.records.length > input.pageLimit) throw new Error("bundle exceeds declared page limit");
  if (input.createdAt.length > 64 || !Number.isFinite(Date.parse(input.createdAt))) {
    throw new Error("invalid bundle creation timestamp");
  }
  if (!input.coverage) throw new Error("bundle coverage information is required");
  if (input.records.length !== input.coverage.successfulCount) {
    throw new Error("bundle coverage successful count does not match document count");
  }
  const coverageCounts = [
    input.coverage.receivedCount,
    input.coverage.successfulCount,
    input.coverage.failedCount,
    input.coverage.duplicateCount,
    input.coverage.rejectedCount,
    input.coverage.omittedCount,
    input.coverage.unresolvedCount,
  ];
  if (!coverageCounts.every((count) => Number.isSafeInteger(count) && count >= 0) ||
    (input.coverage.providerReportedCount !== null &&
      (!Number.isSafeInteger(input.coverage.providerReportedCount) || input.coverage.providerReportedCount < 0))) {
    throw new Error("bundle coverage contains an invalid count");
  }
  if (typeof input.coverage.paginationComplete !== "boolean" ||
    typeof input.coverage.totalsConsistent !== "boolean" ||
    !["complete", "incomplete", "unknown"].includes(input.coverage.paginationState)) {
    throw new Error("bundle coverage state is malformed");
  }
  const failures = input.failures ?? [];
  if (failures.length !== input.coverage.failedCount) {
    throw new Error("bundle coverage failed count does not match failure records");
  }
  const unresolved = input.coverage.failedCount + input.coverage.rejectedCount + input.coverage.omittedCount;
  if (input.coverage.unresolvedCount !== unresolved) {
    throw new Error("bundle coverage unresolved count is inconsistent");
  }

  let totalMarkdownBytes = 0;
  if (typeof input.coverage.explanation !== "string" || input.coverage.explanation.length > 1024) {
    throw new Error("bundle coverage string limit exceeded");
  }
  let metadataEstimate = [
    input.sourceUrl,
    input.scope,
    input.provider,
    input.snapshotIdentity,
    input.createdAt,
    input.coverage.explanation,
  ].reduce((total, value) => total + jsonStringUpperBound(value), 0);
  if (input.records.length > MAX_CRAWL_PAGES || input.warnings.length > 100 || failures.length > MAX_CRAWL_PAGES) {
    throw new Error("bundle metadata exceeds record limit");
  }
  for (const value of [input.sourceUrl, input.scope, input.provider, input.snapshotIdentity]) {
    if (!value || value.length > 2048) throw new Error("bundle metadata exceeds string limit");
  }
  for (const warning of input.warnings) {
    if (warning.length > 1024) throw new Error("bundle warning exceeds string limit");
    metadataEstimate += jsonStringUpperBound(warning);
  }
  for (const failure of failures) {
    if (failure.url.length > 2048 || failure.reason.length > 1024) {
      throw new Error("bundle failure metadata exceeds string limit");
    }
    metadataEstimate += jsonStringUpperBound(failure.url) + jsonStringUpperBound(failure.reason);
  }
  if (input.sourceMetadata) {
    validateSourceMetadata(input.sourceMetadata);
    const encodedMetadata = JSON.stringify(input.sourceMetadata);
    if (encodedMetadata.length > 16 * 1024) throw new Error("bundle source provenance exceeds metadata limit");
    metadataEstimate += jsonStringUpperBound(encodedMetadata);
  }
  const supplementalFiles = input.supplementalFiles ?? new Map<string, Uint8Array>();
  if (supplementalFiles.size > 8) throw new Error("bundle supplemental file count exceeds limit");
  let supplementalBytes = 0;
  for (const [path, bytes] of supplementalFiles) {
    if (!isSafeBundlePath(path) || path === "SHA256SUMS" || !path.startsWith("licenses/") ||
      !(bytes instanceof Uint8Array) || bytes.byteLength > MAX_MARKDOWN_PAGE_BYTES) {
      throw new Error("bundle supplemental file is invalid");
    }
    supplementalBytes += bytes.byteLength;
    if (supplementalBytes > MAX_MARKDOWN_TOTAL_BYTES) throw new Error("bundle supplemental files exceed byte limit");
  }
  const normalizedMarkdown: string[] = [];
  for (const record of input.records) {
    if (!record.sourceUrl || !record.finalUrl || record.sourceUrl.length > 2048 || record.finalUrl.length > 2048) {
      throw new Error("bundle document URL exceeds string limit");
    }
    if (typeof record.markdown !== "string") throw new Error("bundle document Markdown must be a string");
    if (record.markdown.length > MAX_MARKDOWN_PAGE_BYTES) {
      throw new Error("bundle Markdown page exceeded byte limit");
    }
    const pageBytes = utf8ByteLength(record.markdown);
    if (pageBytes > MAX_MARKDOWN_PAGE_BYTES) throw new Error("bundle Markdown page exceeded byte limit");
    totalMarkdownBytes += pageBytes;
    if (totalMarkdownBytes > MAX_MARKDOWN_TOTAL_BYTES) throw new Error("bundle Markdown collection exceeded byte limit");
    metadataEstimate += jsonStringUpperBound(record.sourceUrl) + jsonStringUpperBound(record.finalUrl);
    normalizedMarkdown.push(normalizeMarkdown(record.markdown));
  }
  // Each body appears once as a document and once in combined.md; reserve
  // bounded metadata/checksum overhead before encoding, copying, or hashing.
  if (totalMarkdownBytes * 2 + metadataEstimate * 3 + 64 * 1024 > MAX_BUNDLE_BYTES) {
    throw new Error("bundle estimated byte limit exceeded");
  }

  const files = new Map<string, Uint8Array>();
  const documents: Array<Record<string, unknown>> = [];
  const combined: string[] = [];
  const seenUrls = new Set<string>();
  for (const [index, record] of input.records.entries()) {
    const sourceUrl = record.sourceUrl;
    const finalUrl = record.finalUrl;
    const markdown = normalizedMarkdown[index];
    if (!sourceUrl || !finalUrl || seenUrls.has(sourceUrl)) throw new Error("bundle contains missing or duplicate page URL");
    seenUrls.add(sourceUrl);
    const body = encoder.encode(markdown);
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
      ...(record.sourcePath === undefined ? {} : { source_path: record.sourcePath }),
      ...(record.originalSha256 === undefined ? {} : { original_sha256: record.originalSha256 }),
      ...(record.convertedSha256 === undefined ? {} : { converted_sha256: record.convertedSha256 }),
      ...(record.gitBlobSha1 === undefined ? {} : { git_blob_sha1: record.gitBlobSha1 }),
      converter_version: null,
      rights_status: input.sourceMetadata?.license ? input.sourceMetadata.license.identity : "unknown",
      warnings: record.warnings ?? [],
    });
    combined.push(`<!-- Source: ${sourceUrl} -->\n\n${markdown.trimEnd()}`);
  }

  const coverage = input.coverage;
  const internallyAccounted = coverage.receivedCount === coverage.successfulCount +
    coverage.failedCount + coverage.duplicateCount + coverage.rejectedCount + coverage.omittedCount;
  const providerCountsMatch = coverage.providerReportedCount !== null &&
    coverage.providerReportedCount === coverage.receivedCount;
  const coverageStatus = coverage.status === "complete_within_declared_scope" &&
    !coverage.limitHit && coverage.unresolvedCount === 0 &&
    coverage.paginationComplete && coverage.paginationState === "complete" &&
    coverage.totalsConsistent && internallyAccounted && providerCountsMatch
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
    ...(input.sourceMetadata === undefined ? {} : { source_metadata: input.sourceMetadata }),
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
      pagination_state: coverage.paginationState,
      provider_reported_count: coverage.providerReportedCount,
      received_count: coverage.receivedCount,
      acquired_count: documents.length,
      successful_count: coverage.successfulCount,
      duplicate_count: coverage.duplicateCount,
      rejected_count: coverage.rejectedCount,
      failed_count: coverage.failedCount,
      omitted_count: coverage.omittedCount,
      totals_consistent: coverage.totalsConsistent && internallyAccounted && providerCountsMatch,
      unresolved_count: coverage.unresolvedCount,
      explanation: coverageStatus === "complete_within_declared_scope"
        ? coverage.explanation
        : `${coverage.explanation} Coverage is partial because required counts or pagination evidence are missing or inconsistent.`,
    },
    documents,
    failures,
    warnings: input.warnings,
  };
  for (const [path, bytes] of supplementalFiles) {
    if (files.has(path)) throw new Error("bundle supplemental file collides with a generated file");
    files.set(path, new Uint8Array(bytes));
  }
  files.set("manifest.json", encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));
  files.set("README.md", encoder.encode(`# Scribe Document Bundle\n\nSnapshot: \`${input.snapshotIdentity}\`\n\nSource: ${input.sourceUrl}\n\nCoverage: **${coverageStatus}** — ${coverage.explanation}\n\nRights status: ${input.sourceMetadata?.license ? `${input.sourceMetadata.license.identity} license included in licenses/.` : "unknown; bundle is private and not cleared for redistribution."}\n`));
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
  if (sizeBytes > MAX_BUNDLE_BYTES) throw new Error("bundle exceeds byte limit");
  const sha256sum = await sha256(await concatenate(entries.map(([, bytes]) => bytes)));
  return { files, sizeBytes, sha256: sha256sum };
}

function validateSourceMetadata(metadata: BundleSourceMetadata): void {
  if (metadata.provider !== "github-document" || metadata.repository_url !== "https://github.com/anomalyco/opencode" ||
    !/^[a-f0-9]{40}$/.test(metadata.commit_sha) || metadata.source_paths.length > 6 ||
    metadata.source_paths.some((path) => !path.startsWith("services/site/src/docs/content/") || path.length > 256) ||
    metadata.license.identity !== "MIT" || metadata.license.source_path !== "LICENSE" ||
    metadata.license.source_url.length > 2048 || !/^[a-f0-9]{64}$/.test(metadata.license.sha256) ||
    !/^[a-f0-9]{40}$/.test(metadata.license.git_blob_sha1) ||
    !Number.isFinite(Date.parse(metadata.acquired_at)) ||
    !Number.isSafeInteger(metadata.success_count) || metadata.success_count < 0 ||
    !Number.isSafeInteger(metadata.failure_count) || metadata.failure_count < 0 ||
    metadata.failed_files.length !== metadata.failure_count ||
    metadata.failed_files.length > 5 || metadata.conversion_warnings.length > 5 ||
    !["complete", "partial"].includes(metadata.coverage)) {
    throw new Error("bundle GitHub source provenance is invalid");
  }
  for (const failure of metadata.failed_files) {
    if (!failure.path.startsWith("services/site/src/docs/content/") || failure.path.length > 256 ||
      !failure.reason || failure.reason.length > 512) {
      throw new Error("bundle GitHub source failure metadata is invalid");
    }
  }
  for (const warning of metadata.conversion_warnings) {
    if (warning.length > 1024) throw new Error("bundle conversion warning exceeds limit");
  }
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

function jsonStringUpperBound(value: string): number {
  // JSON may escape any UTF-16 code unit as six ASCII bytes (\uXXXX).
  return value.length * 6 + 2;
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
