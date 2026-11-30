import { randomUUID } from "node:crypto";
import { createStoredZip, readStoredZip } from "../phase1/zip.ts";
import {
  identifyGitHubLicense,
  type GitHubDocumentSourceResult,
} from "../phase1/github-document-provider.ts";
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

export class SnapshotPublicationStateUnknownError extends Error {
  readonly code = "publication_state_unknown";

  constructor() {
    super("snapshot publication state is unknown");
    this.name = "SnapshotPublicationStateUnknownError";
  }
}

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
    const licenseIdentity = identifyGitHubLicense(result.license.content);
    if (licenseIdentity === "unknown") throw new Error("source license identity is unknown");

    const createdAt = this.now().toISOString();
    const snapshotId = randomUUID();
    const files = await buildSnapshotFiles(source, result, snapshotId, currentSource.latestSnapshotId, createdAt, licenseIdentity);
    const zipBytes = await createStoredZip(files);
    const objectPrefix = `phase2/snapshots/${snapshotId}`;
    const bundleKey = `${objectPrefix}/bundle.zip`;
    const documentLookup: Record<string, { path: string; sha256: string }> = {};
    for (const [path, bytes] of files) {
      if (path.startsWith("documents/") && path.endsWith(".md")) {
        documentLookup[path.slice("documents/".length, -".md".length)] = { path, sha256: sha256(bytes) };
      }
    }

    const receipt = {
      schema_version: 2,
      snapshot_id: snapshotId,
      bundle: { object_key: bundleKey, sha256: sha256(zipBytes), size_bytes: zipBytes.byteLength },
      files: Object.fromEntries([...files].map(([path, bytes]) =>
        [path, { sha256: sha256(bytes), size_bytes: bytes.byteLength }]
      )),
      documents: documentLookup,
    };
    const receiptBytes = encoder.encode(`${JSON.stringify(receipt, null, 2)}\n`);
    const receiptSha256 = sha256(receiptBytes);
    await this.storage.putBatch([
      { key: bundleKey, bytes: zipBytes, contentType: "application/zip" },
      { key: `${objectPrefix}/receipt.json`, bytes: receiptBytes, contentType: "application/json" },
    ]);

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
    await this.snapshots.createSnapshot(snapshotInput);
    try {
      return await this.snapshots.finalizeSnapshot({
        sourceId: source.sourceId,
        jobId,
        snapshotId,
        expectedParentSnapshotId: currentSource.latestSnapshotId,
        configRevision: currentSource.configRevision,
        compatibilityFingerprint: currentSource.compatibilityFingerprint,
        receiptSha256,
      });
    } catch (error) {
      try {
        const [persistedSnapshot, persistedJob, persistedSource] = await Promise.all([
          this.snapshots.getSnapshot(snapshotId),
          this.jobs.getJob(jobId),
          this.sources.getSource(source.sourceId),
        ]);
        if (persistedSnapshot?.status === "committed" &&
          persistedJob?.status === "complete" &&
          persistedSource?.latestSnapshotId === snapshotId) {
          return persistedSnapshot;
        }
      } catch {
        throw new SnapshotPublicationStateUnknownError();
      }
      throw error;
    }
  }

  async readArtifact(
    snapshotId: string,
    format: ArtifactFormat,
    documentId?: string,
  ): Promise<VerifiedArtifact> {
    const snapshot = await this.snapshots.getSnapshot(snapshotId);
    if (!snapshot || snapshot.status !== "committed") throw new Error("snapshot is unavailable");
    const prefix = `phase2/snapshots/${snapshotId}`;
    const receiptKey = `${prefix}/receipt.json`;
    const bundleKey = `${prefix}/bundle.zip`;
    const storedObjects = await this.storage.getBatch([receiptKey, bundleKey]);
    const receiptBytes = storedObjects.get(receiptKey);
    if (!receiptBytes || sha256(receiptBytes) !== snapshot.objectReceiptSha256) {
      throw new Error("snapshot receipt is unavailable or corrupt");
    }
    let receipt: {
      schema_version?: unknown;
      snapshot_id?: unknown;
      bundle?: { object_key?: unknown; sha256?: unknown; size_bytes?: unknown };
      files?: Record<string, { sha256?: unknown; size_bytes?: unknown }>;
      documents?: Record<string, { path?: unknown; sha256?: unknown }>;
    };
    try {
      receipt = JSON.parse(decoder.decode(receiptBytes));
    } catch {
      throw new Error("snapshot receipt is malformed");
    }
    if (receipt.schema_version !== 2 || receipt.snapshot_id !== snapshotId ||
      !receipt.files || !receipt.documents || !receipt.bundle ||
      receipt.bundle.object_key !== `${prefix}/bundle.zip` ||
      typeof receipt.bundle.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.bundle.sha256) ||
      !Number.isSafeInteger(receipt.bundle.size_bytes)) {
      throw new Error("snapshot receipt identity is invalid");
    }
    const zipBytes = storedObjects.get(bundleKey);
    if (!zipBytes || typeof receipt.bundle.size_bytes !== "number" ||
      zipBytes.byteLength !== receipt.bundle.size_bytes ||
      sha256(zipBytes) !== receipt.bundle.sha256) {
      throw new Error("snapshot bundle is unavailable or corrupt");
    }
    const bundleFiles = readStoredZip(zipBytes);
    verifyBundleFiles(bundleFiles, receipt.files, receipt.documents, snapshot.manifestSha256, snapshotId);

    let bytes: Uint8Array;
    let digest: string;
    let fileName: string;
    let contentType: string;
    if (format === "document") {
      if (!documentId || !/^[a-f0-9]{64}$/.test(documentId)) throw new Error("document ID is invalid");
      const document = receipt.documents[documentId];
      if (!document || typeof document.path !== "string" || typeof document.sha256 !== "string") {
        throw new Error("document is unavailable");
      }
      const metadata = receipt.files[document.path];
      const content = bundleFiles.get(document.path);
      if (!metadata || !content || metadata.sha256 !== document.sha256) {
        throw new Error("document is not present in the verified bundle");
      }
      bytes = content;
      digest = document.sha256;
      fileName = `${documentId}.md`;
      contentType = "text/markdown; charset=utf-8";
    } else {
      const path = format === "combined" ? "combined.md" :
        format === "manifest" ? "manifest.json" : "bundle.zip";
      if (format === "zip") {
        bytes = zipBytes;
        digest = receipt.bundle.sha256;
      } else {
        const metadata = receipt.files[path];
        const content = bundleFiles.get(path);
        if (!metadata || !content) throw new Error("artifact is unavailable in the verified bundle");
        bytes = content;
        digest = String(metadata.sha256);
      }
      fileName = path;
      contentType = contentTypeFor(path);
    }
    if (!/^[a-f0-9]{64}$/.test(digest) || sha256(bytes) !== digest) {
      throw new Error("artifact integrity check failed");
    }
    if (format === "manifest" && digest !== snapshot.manifestSha256) {
      throw new Error("manifest does not match snapshot metadata");
    }
    return { snapshotId, bytes, sha256: digest, contentType, fileName };
  }
}

function verifyBundleFiles(
  bundle: Map<string, Uint8Array>,
  receiptFiles: Record<string, { sha256?: unknown; size_bytes?: unknown }>,
  receiptDocuments: Record<string, { path?: unknown; sha256?: unknown }>,
  manifestDigest: string,
  snapshotId: string,
): void {
  if (bundle.size !== Object.keys(receiptFiles).length) {
    throw new Error("snapshot bundle entries do not match the receipt");
  }
  for (const [path, bytes] of bundle) {
    const metadata = receiptFiles[path];
    if (!metadata || metadata.size_bytes !== bytes.byteLength ||
      typeof metadata.sha256 !== "string" || sha256(bytes) !== metadata.sha256) {
      throw new Error("snapshot bundle entry failed receipt verification");
    }
  }
  const manifestBytes = bundle.get("manifest.json");
  if (!manifestBytes || sha256(manifestBytes) !== manifestDigest) {
    throw new Error("manifest does not match snapshot metadata");
  }
  let manifest: {
    snapshot_id?: unknown;
    documents?: Array<{
      id?: unknown;
      path?: unknown;
      source_url?: unknown;
      content_sha256?: unknown;
    }>;
  };
  try {
    manifest = JSON.parse(decoder.decode(manifestBytes));
  } catch {
    throw new Error("snapshot manifest is malformed");
  }
  const checksumsBytes = bundle.get("SHA256SUMS");
  if (!checksumsBytes || !manifest || !Array.isArray(manifest.documents)) {
    throw new Error("snapshot bundle contract is incomplete");
  }
  const checksumEntries = new Map<string, string>();
  for (const line of decoder.decode(checksumsBytes).trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match || checksumEntries.has(match[2]!)) throw new Error("snapshot checksum manifest is invalid");
    checksumEntries.set(match[2]!, match[1]!);
  }
  if (manifest.snapshot_id !== snapshotId ||
    checksumEntries.size !== bundle.size - 1) {
    throw new Error("snapshot bundle manifest is inconsistent");
  }
  for (const [path, bytes] of bundle) {
    if (path === "SHA256SUMS") continue;
    if (checksumEntries.get(path) !== sha256(bytes)) throw new Error("snapshot checksum verification failed");
  }
  for (const document of manifest.documents) {
    if (typeof document.id !== "string" || typeof document.path !== "string" ||
      typeof document.source_url !== "string" || typeof document.content_sha256 !== "string") {
      throw new Error("snapshot document manifest is invalid");
    }
    const bytes = bundle.get(document.path);
    const receiptDocument = receiptDocuments[document.id];
    const expectedId = sha256(encoder.encode(document.source_url));
    if (!bytes || sha256(bytes) !== document.content_sha256 ||
      receiptFiles[document.path]?.sha256 !== document.content_sha256 ||
      document.id !== expectedId || document.path !== `documents/${document.id}.md` ||
      receiptDocument?.path !== document.path || receiptDocument.sha256 !== document.content_sha256) {
      throw new Error("snapshot document bytes do not match manifest");
    }
  }
  if (Object.keys(receiptDocuments).length !== manifest.documents.length) {
    throw new Error("snapshot receipt document index is inconsistent");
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

function contentTypeFor(path: string): string {
  if (path.endsWith(".md")) return "text/markdown";
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".zip")) return "application/zip";
  return "text/plain";
}
