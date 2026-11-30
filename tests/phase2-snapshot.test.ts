import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { GitHubDocumentSourceResult } from "../src/phase1/github-document-provider.ts";
import { readStoredZip } from "../src/phase1/zip.ts";
import type {
  BudgetRepository,
  JobRepository,
  Phase2Job,
  Phase2Snapshot,
  SnapshotRepository,
  SourceRecord,
  SourceRepository,
} from "../src/phase2/model.ts";
import {
  SnapshotPublicationStateUnknownError,
  SnapshotService,
} from "../src/phase2/snapshot-service.ts";
import { Phase2ReservedStorage } from "../src/phase2/phase2-storage.ts";

const fingerprint = "a".repeat(64);
const source: SourceRecord = {
  sourceId: "source-1",
  displayName: "Docs",
  owner: "example",
  repository: "docs",
  ref: "main",
  paths: ["docs/index.md"],
  maxDocuments: 1,
  permissionStatus: "granted",
  rightsStatus: "confirmed",
  configRevision: 1,
  compatibilityFingerprint: fingerprint,
  latestSnapshotId: "previous",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

function makeResult(coverage: "complete" | "partial" = "complete"): GitHubDocumentSourceResult {
  const license = new TextEncoder().encode("MIT License\nCopyright 2026 Example\n");
  const markdown = "# Example\n\nSafe text.\n";
  const bytes = new TextEncoder().encode(markdown);
  return {
    provider: "github-document",
    repository: "example/docs",
    repositoryUrl: "https://github.com/example/docs",
    commit: "0123456789abcdef0123456789abcdef01234567",
    sourceIdentity: "github-document://example/docs@0123456789abcdef0123456789abcdef01234567/docs/index.md;license=LICENSE",
    license: {
      path: "LICENSE",
      sourceUrl: "https://raw.githubusercontent.com/example/docs/commit/LICENSE",
      content: new TextDecoder().decode(license),
      sourceBytes: license,
      sha256: sha256(license),
      gitBlobSha1: "b".repeat(40),
    },
    documents: [{
      path: "docs/index.md",
      sourceUrl: "https://raw.githubusercontent.com/example/docs/commit/docs/index.md",
      sourceBytes: bytes,
      originalSha256: sha256(bytes),
      gitBlobSha1: "c".repeat(40),
      markdown,
      convertedSha256: sha256(bytes),
    }],
    failures: coverage === "complete" ? [] : [{ path: "docs/failed.md", reason: "timeout" }],
    warnings: [],
    requestCount: 3,
    coverage,
  };
}

function makeHarness(options: {
  rightsStatus?: "unknown" | "confirmed" | "restricted";
  failPut?: boolean;
  finalizeFailure?: "before" | "after" | "unreadable";
  failBudgetKey?: string;
} = {}) {
  const calls: string[] = [];
  const budgetRequests: Array<{ budgetKey: string; amount: number }> = [];
  const objects = new Map<string, Uint8Array>();
  const sourceRecord = { ...source, rightsStatus: options.rightsStatus ?? "confirmed" };
  const job: Phase2Job = {
    jobId: "job-1",
    sourceId: source.sourceId,
    idempotencyKey: "request-1",
    status: "running",
    configRevision: 1,
    compatibilityFingerprint: fingerprint,
    errorCode: null,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
  const snapshots: Phase2Snapshot[] = [];
  let publicationAttempted = false;
  const sourceRepo = {
    async getSource() {
      if (publicationAttempted && options.finalizeFailure === "unreadable") throw new Error("database unavailable");
      return sourceRecord;
    },
  } as unknown as SourceRepository;
  const jobRepo = {
    async getJob() {
      if (publicationAttempted && options.finalizeFailure === "unreadable") throw new Error("database unavailable");
      return job;
    },
    async updateJob(_jobId: string, status: Phase2Job["status"]) {
      (job as { status: Phase2Job["status"] }).status = status;
      return job;
    },
  } as unknown as JobRepository;
  const snapshotRepo = {
    async createSnapshot(input: Omit<Phase2Snapshot, "status" | "createdAt">) {
      if (snapshots.some((item) => item.jobId === input.jobId)) throw new Error("duplicate job snapshot");
      const snapshot = { ...input, status: "staged" as const, createdAt: new Date().toISOString() };
      snapshots.push(snapshot);
      return snapshot;
    },
    async finalizeSnapshot(input: {
      snapshotId: string;
      receiptSha256: string;
      sourceId: string;
    }) {
      publicationAttempted = true;
      const snapshot = snapshots.find((item) => item.snapshotId === input.snapshotId)!;
      if (snapshot.objectReceiptSha256 !== input.receiptSha256) throw new Error("receipt mismatch");
      if (options.finalizeFailure === "before" || options.finalizeFailure === "unreadable") {
        throw new Error("publication rejected");
      }
      snapshot.status = "committed";
      (job as { status: Phase2Job["status"] }).status = "complete";
      (sourceRecord as { latestSnapshotId: string | null }).latestSnapshotId = input.snapshotId;
      calls.push("finalize");
      if (options.finalizeFailure === "after") {
        throw new Error("database response lost");
      }
      return snapshot;
    },
    async getSnapshot(snapshotId: string) {
      if (publicationAttempted && options.finalizeFailure === "unreadable") throw new Error("database unavailable");
      return snapshots.find((item) => item.snapshotId === snapshotId) ?? null;
    },
  } as unknown as SnapshotRepository;
  const budgetRepo = {
    async reserveBudget(input: { budgetKey: string; amount: number }) {
      budgetRequests.push(input);
      calls.push("reserve-budget");
      if (input.budgetKey === options.failBudgetKey) throw new Error("budget exhausted");
    },
    async commitBudgetReservation() {},
  } as unknown as BudgetRepository;
  const receipts = new Map<string, { sha256: string; committed: boolean }>();
  const receiptRepo = {
    async reserveObject(key: string, digest: string) {
      if (receipts.has(key)) throw new Error("object reservation denied");
      receipts.set(key, { sha256: digest, committed: false });
      calls.push(`reserve-object:${key}`);
    },
    async commitObject(key: string, digest: string) {
      const receipt = receipts.get(key);
      if (!receipt || receipt.sha256 !== digest || receipt.committed) throw new Error("object commit denied");
      receipt.committed = true;
    },
    async getObjectReceipt(key: string) { return receipts.get(key) ?? null; },
  };
  const io = {
    async put(key: string, bytes: Uint8Array) {
      calls.push(`put:${key}`);
      if (options.failPut) throw new Error("ambiguous object write");
      if (objects.has(key)) throw new Error("overwrite denied");
      objects.set(key, new Uint8Array(bytes));
    },
    async get(key: string) { return objects.get(key) ?? null; },
  };
  const storage = new Phase2ReservedStorage(io, budgetRepo, receiptRepo);
  const service = new SnapshotService({
    sources: sourceRepo,
    jobs: jobRepo,
    snapshots: snapshotRepo,
    storage,
    now: () => new Date("2026-11-29T00:00:00.000Z"),
  });
  return { service, calls, objects, receipts, snapshots, storage, job, sourceRecord, budgetRequests };
}

test("partial result never promotes latest", async () => {
  const { service, calls } = makeHarness();
  await assert.rejects(service.commit("job-1", source, makeResult("partial")), /partial|coverage/i);
  assert.equal(calls.includes("promote"), false);
});

test("unknown license never promotes latest", async () => {
  const { service, calls } = makeHarness({ rightsStatus: "unknown" });
  await assert.rejects(service.commit("job-1", { ...source, rightsStatus: "unknown" }, makeResult()), /rights/i);
  assert.equal(calls.includes("promote"), false);
});

test("incompatible fingerprint requires complete acquisition", async () => {
  const { service, calls } = makeHarness();
  const oldJobFingerprint = "b".repeat(64);
  const jobSource = { ...source, compatibilityFingerprint: oldJobFingerprint };
  await assert.rejects(service.commit("job-1", jobSource, makeResult()), /configuration|fingerprint/i);
  assert.equal(calls.includes("promote"), false);
});

test("uncertain object PUT never retries or publishes", async () => {
  const { storage, calls } = makeHarness({ failPut: true });
  const bytes = new TextEncoder().encode("artifact");
  await assert.rejects(
    storage.put("phase2/snapshots/test/one.bin", bytes, "application/octet-stream"),
    /ambiguous/i,
  );
  await assert.rejects(
    storage.put("phase2/snapshots/test/one.bin", bytes, "application/octet-stream"),
    /reservation/i,
  );
  assert.equal(calls.filter((call) => call.startsWith("put:")).length, 1);
});

test("snapshot reserves both PUTs and read-back GETs before its first object write", async () => {
  const { service, calls, budgetRequests } = makeHarness({ failBudgetKey: "global:object_gets" });

  await assert.rejects(service.commit("job-1", source, makeResult()), /budget exhausted/i);

  assert.deepEqual(budgetRequests.map(({ budgetKey, amount }) => ({ budgetKey, amount })), [
    { budgetKey: "global:object_puts", amount: 2 },
    { budgetKey: "global:object_gets", amount: 2 },
  ]);
  assert.equal(calls.some((call) => call.startsWith("put:")), false);
});

test("receipt hash is checked on every read", async () => {
  const { storage, objects, receipts } = makeHarness();
  const bytes = new TextEncoder().encode("artifact");
  await storage.put("phase2/snapshots/test/one.bin", bytes, "application/octet-stream");
  const key = "phase2/snapshots/test/one.bin";
  objects.set(key, new TextEncoder().encode("tampered"));
  await assert.rejects(storage.get(key), /receipt|integrity|hash/i);
  assert.equal(receipts.get(key)?.committed, true);
});

test("zip manifest and document digests match exact bytes", async () => {
  const { service, objects } = makeHarness();
  const snapshot = await service.commit("job-1", source, makeResult());
  const zip = objects.get(`phase2/snapshots/${snapshot.snapshotId}/bundle.zip`);
  assert.ok(zip);
  const files = readStoredZip(zip!);
  const manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json")));
  const document = manifest.documents[0];
  const bytes = files.get(document.path);
  assert.ok(bytes);
  assert.equal(document.content_sha256, sha256(bytes!));
  assert.equal(manifest.snapshot_id, snapshot.snapshotId);
});

test("snapshot persists only a bundle and receipt and serves verified embedded artifacts", async () => {
  const { service, objects, calls } = makeHarness();
  const result = makeResult();
  const snapshot = await service.commit("job-1", source, result);
  const prefix = `phase2/snapshots/${snapshot.snapshotId}/`;

  assert.ok(calls.includes("finalize"));
  assert.equal(calls.includes("promote"), false);
  assert.equal(calls.includes("job:complete"), false);
  assert.deepEqual([...objects.keys()].sort(), [`${prefix}bundle.zip`, `${prefix}receipt.json`].sort());
  const manifest = await service.readArtifact(snapshot.snapshotId, "manifest");
  const combined = await service.readArtifact(snapshot.snapshotId, "combined");
  const document = await service.readArtifact(snapshot.snapshotId, "document",
    sha256(new TextEncoder().encode(result.documents[0]!.sourceUrl)));
  assert.equal(sha256(manifest.bytes), snapshot.manifestSha256);
  assert.deepEqual(document.bytes, new TextEncoder().encode(result.documents[0]!.markdown));
  assert.equal(new TextDecoder().decode(combined.bytes).includes("# Example"), true);
  assert.deepEqual(
    (await service.readArtifact(snapshot.snapshotId, "zip")).bytes,
    objects.get(`${prefix}bundle.zip`),
  );
});

test("tampered persisted snapshot bundle is never served", async () => {
  const { service, objects } = makeHarness();
  const snapshot = await service.commit("job-1", source, makeResult());
  objects.set(
    `phase2/snapshots/${snapshot.snapshotId}/bundle.zip`,
    new TextEncoder().encode("tampered archive"),
  );

  await assert.rejects(service.readArtifact(snapshot.snapshotId, "manifest"), /integrity|corrupt/i);
});

test("ambiguous atomic publication is reconciled from durable state", async () => {
  const { service, job, sourceRecord } = makeHarness({ finalizeFailure: "after" });

  const snapshot = await service.commit("job-1", source, makeResult());

  assert.equal(snapshot.status, "committed");
  assert.equal(job.status, "complete");
  assert.equal(sourceRecord.latestSnapshotId, snapshot.snapshotId);
});

test("unreadable publication result is reported unknown without replacing old latest", async () => {
  const { service, job, sourceRecord } = makeHarness({ finalizeFailure: "unreadable" });

  await assert.rejects(
    service.commit("job-1", source, makeResult()),
    SnapshotPublicationStateUnknownError,
  );

  assert.equal(job.status, "running");
  assert.equal(sourceRecord.latestSnapshotId, "previous");
});

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
