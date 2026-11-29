import { randomUUID } from "node:crypto";
import { createStoredZip } from "../phase1/zip.ts";
import type { GitHubDocumentSourceResult } from "../phase1/github-document-provider.ts";
import type {
  BudgetRepository,
  JobRepository,
  NewPhase2Snapshot,
  ObjectReceiptRepository,
  Phase2Snapshot,
  SnapshotRepository,
  SourceRecord,
  SourceRepository,
} from "./model.ts";
import { Phase2ReservedStorage, sha256 } from "./phase2-storage.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export type ArtifactFormat = "document" | "combined" | "manifest" | "zip";

export interface VerifiedArtifact {
  snapshotId: string;
  bytes: Uint8Array;
  sha256: string;
  contentType: string;
  fileName: string;
}

export interface SnapshotServiceDependencies {
  sources: SourceRepository;
  jobs: JobRepository;
  snapshots: SnapshotRepository;
  storage: Phase2ReservedStorage;
  now?: () => Date;
}

export class SnapshotService {
  private readonly sources: SourceRepository;
  private readonly jobs: JobRepository;
  private readonly snapshots: SnapshotRepository;
  private readonly storage: Phase2ReservedStorage;
  private readonly now: () => Date;

  constructor(dependencies: SnapshotServiceDependencies) {
    this.sources = dependencies.sources;
    this.jobs = dependencies.jobs;
    this.snapshots = dependencies.snapshots;
    this.storage = dependencies.storage;
    this.now = dependencies.now ?? (() => new Date());
  }

  async commit(
    jobId: string,
    source: SourceRecord,
    result: GitHubDocumentSourceResult,
  ): Promise<Phase2Snapshot> {
    const currentSource = await this.sources.getSource(source.sourceId);
    const job = await this.jobs.getJob(jobId);
    if (!currentSource || !job || job.sourceId !== source.sourceId || job.status !== "running") {
      throw new Error("snapshot source or running job is unavailable");
    }
    if (currentSource.permissionStatus !== "granted" || currentSource.rightsStatus !== "confirmed") {
      throw new Error("source rights or acquisition permission is not confirmed");
    }
    if (source.compatibilityFingerprint !== currentSource.compatibilityFingerprint ||
      job.compatibilityFingerprint !== currentSource.compatibilityFingerprint ||
      job.configRevision !== currentSource.configRevision) {
      throw new Error("source configuration fingerprint changed; a complete reconciliation is required");
    }
    if (result.coverage !== "complete" || result.failures.length !== 0 ||
      result.documents.length !== source.paths.length || result.documents.length === 0) {
      throw new Error("partial GitHub acquisition cannot be promoted as a snapshot");
    }
    const expectedPaths = [...source.paths].sort(compareGitHubPaths);
    const receivedPaths = result.documents.map((document) => document.path).sort(compareGitHubPaths);
    if (expectedPaths.some((path, index) => path !== receivedPaths[index])) {
      throw new Error("GitHub result does not match the complete registered path set");
    }
    const licenseIdentity = identifyLicense(result.license.content);
    if (licenseIdentity === "unknown") throw new Error("source license identity is unknown");

    const createdAt = this.now().toISOString();
    const snapshotId = randomUUID();
    const files = await buildSnapshotFiles(source, result, snapshotId, currentSource.latestSnapshotId, createdAt, licenseIdentity);
    const zipBytes = await createStoredZip(files);
    const artifacts = new Map(files);
    artifacts.set("bundle.zip", zipBytes);
    const objectPrefix = `phase2/snapshots/${snapshotId}`;
    const documentLookup = new Map<string, { objectKey: string; sha256: string }>();
    const receiptFiles: Record<string, { sha256: string; sizeBytes: number }> = {};

    for (const [path, bytes] of artifacts) {
      const objectKey = `${objectPrefix}/${path}`;
      const digest = sha256(bytes);
      await this.storage.put(objectKey, bytes, contentTypeFor(path));
      receiptFiles[objectKey] = { sha256: digest, sizeBytes: bytes.byteLength };
      if (path.startsWith("documents/")) {
        documentLookup.set(path.slice("documents/".length, -".md".length), { objectKey, sha256: digest });
      }
    }

    const receipt = {
      schema_version: 1,
      snapshot_id: snapshotId,
      files: receiptFiles,
      documents: Object.fromEntries(documentLookup),
    };
    const receiptBytes = encoder.encode(`${JSON.stringify(receipt, null, 2)}\n`);
    const receiptSha256 = sha256(receiptBytes);
    await this.storage.put(`${objectPrefix}/receipt.json`, receiptBytes, "application/json");

    const manifestSha256 = sha256(files.get("manifest.json")!);
    const snapshotInput: NewPhase2Snapshot = {
      snapshotId,
      sourceId: source.sourceId,
      jobId,
      parentSnapshotId: currentSource.latestSnapshotId,
      commitSha: result.commit,
      licenseIdentity,
      coverageStatus: "complete",
      compatibilityFingerprint: currentSource.compatibilityFingerprint,
      manifestSha256,
      objectReceiptSha256: receiptSha256,
    };
    const staged = await this.snapshots.createSnapshot(snapshotInput);
    const committed = await this.snapshots.commitSnapshot(snapshotId, receiptSha256);
    if (committed.status !== "committed" || staged.snapshotId !== committed.snapshotId) {
      throw new Error("snapshot receipt commit was not confirmed");
    }
    await this.jobs.updateJob(jobId, "complete");
    await this.snapshots.promoteSnapshot(source.sourceId, snapshotId);
    return committed;
  }

  async readArtifact(
    snapshotId: string,
    format: ArtifactFormat,
    documentId?: string,
  ): Promise<VerifiedArtifact> {
    const snapshot = await this.snapshots.getSnapshot(snapshotId);
    if (!snapshot || snapshot.status !== "committed") throw new Error("snapshot is unavailable");
    const prefix = `phase2/snapshots/${snapshotId}`;
    const receiptBytes = await this.storage.get(`${prefix}/receipt.json`);
    if (!receiptBytes || sha256(receiptBytes) !== snapshot.objectReceiptSha256) {
      throw new Error("snapshot receipt is unavailable or corrupt");
    }
    let receipt: {
      snapshot_id?: unknown;
      files?: Record<string, { sha256?: unknown; sizeBytes?: unknown }>;
      documents?: Record<string, { objectKey?: unknown; sha256?: unknown }>;
    };
    try {
      receipt = JSON.parse(decoder.decode(receiptBytes));
    } catch {
      throw new Error("snapshot receipt is malformed");
    }
    if (receipt.snapshot_id !== snapshotId || !receipt.files || !receipt.documents) {
      throw new Error("snapshot receipt identity is invalid");
    }

    let key: string;
    let fileName: string;
    let contentType: string;
    if (format === "document") {
      if (!documentId || !/^[a-f0-9]{64}$/.test(documentId)) throw new Error("document ID is invalid");
      const document = receipt.documents[documentId];
      if (!document || typeof document.objectKey !== "string") throw new Error("document is unavailable");
      key = document.objectKey;
      fileName = `${documentId}.md`;
      contentType = "text/markdown; charset=utf-8";
    } else {
      const path = format === "combined" ? "combined.md" :
        format === "manifest" ? "manifest.json" : "bundle.zip";
      key = `${prefix}/${path}`;
      fileName = path;
      contentType = contentTypeFor(path);
    }
    const metadata = receipt.files[key];
    if (!metadata || typeof metadata.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(metadata.sha256)) {
      throw new Error("artifact is not present in the committed receipt");
    }
    const bytes = await this.storage.get(key);
    if (!bytes || sha256(bytes) !== metadata.sha256) throw new Error("artifact integrity check failed");
    if (format === "manifest" && sha256(bytes) !== snapshot.manifestSha256) {
      throw new Error("manifest does not match snapshot metadata");
    }
    return { snapshotId, bytes, sha256: metadata.sha256, contentType, fileName };
  }
}

async function buildSnapshotFiles(
  source: SourceRecord,
  result: GitHubDocumentSourceResult,
  snapshotId: string,
  parentSnapshotId: string | null,
  createdAt: string,
  licenseIdentity: string,
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const documents = [];
  const combined: string[] = [];
  for (const document of result.documents) {
    const body = encoder.encode(document.markdown.replace(/\r\n?/g, "\n"));
    const id = sha256(encoder.encode(document.sourceUrl));
    const path = `documents/${id}.md`;
    files.set(path, body);
    documents.push({
      id,
      path,
      source_path: document.path,
      source_url: document.sourceUrl,
      fetched_at: createdAt,
      content_sha256: sha256(body),
      size_bytes: body.byteLength,
      original_sha256: document.originalSha256,
      converted_sha256: document.convertedSha256,
      git_blob_sha1: document.gitBlobSha1,
      rights_status: licenseIdentity,
      warnings: [],
    });
    combined.push(`<!-- Source: ${document.sourceUrl} -->\n\n${new TextDecoder().decode(body).trimEnd()}`);
  }
  const manifest = {
    schema_version: "1.0",
    source_id: source.sourceId,
    snapshot_id: snapshotId,
    parent_snapshot_id: parentSnapshotId,
    created_at: createdAt,
    provider: "github-document",
    repository: result.repository,
    repository_url: result.repositoryUrl,
    ref: source.ref,
    commit_sha: result.commit,
    source_identity: result.sourceIdentity,
    collection: {
      config_revision: source.configRevision,
      compatibility_fingerprint: source.compatibilityFingerprint,
      paths: [...source.paths],
      max_documents: source.maxDocuments,
    },
    license: {
      identity: licenseIdentity,
      source_path: result.license.path,
      source_url: result.license.sourceUrl,
      sha256: result.license.sha256,
      git_blob_sha1: result.license.gitBlobSha1,
      rights_status: source.rightsStatus,
    },
    coverage: { status: "complete", acquired_count: documents.length, failed_count: 0 },
    documents,
  };
  files.set("manifest.json", encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));
  files.set("combined.md", encoder.encode(`${combined.join("\n\n---\n\n")}\n`));
  files.set("LICENSE", result.license.sourceBytes);
  files.set(
    "README.md",
    encoder.encode(
      `# Scribe snapshot\n\nSnapshot: \`${snapshotId}\`\n\nRepository: ${result.repositoryUrl}\n\nCommit: \`${result.commit}\`\n\nCoverage: complete.\n\nLicense identity: ${licenseIdentity}.\n`,
    ),
  );
  const checksums = [...files.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([path, bytes]) => `${sha256(bytes)}  ${path}`)
    .join("\n");
  files.set("SHA256SUMS", encoder.encode(`${checksums}\n`));
  return files;
}

function compareGitHubPaths(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

function identifyLicense(content: string): string {
  const spdx = /SPDX-License-Identifier\s*:\s*([A-Za-z0-9.+-]+)/i.exec(content)?.[1];
  if (spdx) return spdx;
  if (/^MIT License\b/im.test(content)) return "MIT";
  if (/^Apache License\s*\n\s*Version 2\.0/im.test(content)) return "Apache-2.0";
  if (/Redistribution and use in source and binary forms, with or without modification/i.test(content)) {
    return "BSD";
  }
  return "unknown";
}

function contentTypeFor(path: string): string {
  if (path.endsWith(".md")) return "text/markdown";
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".zip")) return "application/zip";
  return "text/plain";
}
