import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readStoredZip } from "../src/phase1/zip.ts";
import {
  createGitHubDocumentProvider,
  type GitHubDocumentSourceResult,
} from "../src/phase1/github-document-provider.ts";
import type { GuardedHttpTransport } from "../src/phase1/guarded-http-provider.ts";
import type { SqlExecutor } from "../src/phase1/postgres-adapters.ts";
import type { ObjectIO } from "../src/phase1/reserved-storage.ts";
import { createScribePhase2Handler } from "../functions/scribephase2/index.ts";
import { createPersonalWorker } from "../workers/personal/src/index.ts";

const serviceToken = "phase2-integration-service-token";
const ownerIdentity = "owner@example.com";
const commitSha = "0123456789abcdef0123456789abcdef01234567";
const now = "2026-11-30T12:00:00.000Z";
const licenseBytes = new TextEncoder().encode("MIT License\n\nCopyright 2026 Fixture Authors.\n");
const documentPaths = [
  "README.md",
  "docs/guide.md",
  "docs/install.md",
  "docs/config.md",
  "docs/reference.md",
];
const markdownByPath = new Map(documentPaths.map((path, index) => [
  path,
  new TextEncoder().encode(`# Offline fixture ${index + 1}\n\nStored without execution.\n`),
]));
const objects = new Map<string, Uint8Array>();
const budgetReservations = new Map<string, { budgetKey: string; amount: number; state: string }>();
const objectReceipts = new Map<string, { sha256: string; committed_at: string | null }>();
const sources = new Map<string, Record<string, unknown>>();
const jobs = new Map<string, Record<string, unknown>>();
const snapshots = new Map<string, Record<string, unknown>>();
const budgetState = new Map([
  ["global:jobs", { limit: 2, reserved: 0, committed: 0 }],
  ["global:github_https", { limit: 20, reserved: 0, committed: 0 }],
  ["global:object_puts", { limit: 10, reserved: 0, committed: 0 }],
  ["global:object_gets", { limit: 40, reserved: 0, committed: 0 }],
]);
const transportRequests: string[] = [];
const requestOrder: string[] = [];

test("personal flow registers authorizes acquires snapshots browses and exports", async () => {
  const db = createMemorySql();
  const objectIO = createMemoryObjectIO();
  let failNextGitHubRequest = false;
  const neonHandler = createScribePhase2Handler({
    SCRIBE_PHASE2_SERVICE_TOKEN: serviceToken,
    SCRIBE_PHASE2_OWNER_IDENTITY: ownerIdentity,
  }, {
    db,
    objectIO,
    api: {
      createProvider: (source, reserveHttpsRequest) =>
        createGitHubDocumentProvider({
          source: {
            owner: source.owner,
            repository: source.repository,
            ref: source.ref,
            paths: source.paths,
            maxDocuments: source.maxDocuments,
          },
          transport: createFixtureGitHubTransport(() => {
            if (!failNextGitHubRequest) return false;
            failNextGitHubRequest = false;
            return true;
          }),
          reserveHttpsRequest,
        }),
      now: () => new Date(now),
    },
  });
  let backendStatus = 0;
  let bridgeError = "";
  const edgeWorker = createPersonalWorker({
    verify: async () => ({ email: ownerIdentity }),
    now: () => Date.parse(now),
    fetcher: async (input, init) => {
      try {
        const request = new Request(input, init);
        const response = await neonHandler(request);
        backendStatus = response.status;
        return response;
      } catch (error) {
        bridgeError = error instanceof Error ? error.message : "unknown bridge error";
        throw error;
      }
    },
  });

  const registeredResponse = await edgeWorker.fetch(
    ownerRequest("/api/v1/sources", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Fixture handbook",
        owner: "example",
        repository: "handbook",
        ref: "main",
        paths: documentPaths,
        maxDocuments: 5,
      }),
    }),
    edgeEnvironment(),
  );
  assert.equal(registeredResponse.status, 201, JSON.stringify({ backendStatus, bridgeError }));
  const registered = await registeredResponse.json() as Record<string, unknown>;
  const sourceId = String(registered.sourceId);
  assert.equal(registered.permissionStatus, "pending");
  assert.equal(registered.rightsStatus, "unknown");
  assert.equal(transportRequests.length, 0, "registration must not acquire repository data");

  const permissionResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/permission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        permissionStatus: "granted",
        rightsStatus: "confirmed",
        expectedConfigRevision: registered.configRevision,
        expectedCompatibilityFingerprint: registered.compatibilityFingerprint,
      }),
    }),
    edgeEnvironment(),
  );
  assert.equal(permissionResponse.status, 200);

  const syncResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/sync`, {
      method: "POST",
      headers: { "idempotency-key": "offline-run-1" },
    }),
    edgeEnvironment(),
  );
  assert.equal(syncResponse.status, 202, JSON.stringify({
    body: await syncResponse.clone().text(),
    order: requestOrder.slice(-20),
    reservations: [...budgetReservations.entries()],
  }));
  const sync = await syncResponse.json() as Record<string, unknown>;
  const snapshotId = String(sync.snapshotId);
  const jobId = String(sync.jobId);
  assert.equal(sync.status, "complete");
  assert.equal(transportRequests.length, 7, "commit, license, and five selected documents only");
  assert.ok(requestOrder.indexOf("budget:global:github_https") <
    requestOrder.findIndex((entry) => entry.startsWith("https://api.github.com/")));
  assert.equal([...budgetReservations.values()].filter((reservation) =>
    reservation.budgetKey === "global:github_https").length, 7);
  assert.deepEqual([...objects.keys()].sort(), [
    `phase2/snapshots/${snapshotId}/bundle.zip`,
    `phase2/snapshots/${snapshotId}/receipt.json`,
  ].sort());
  const duplicateSyncResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/sync`, {
      method: "POST",
      headers: { "idempotency-key": "offline-run-1" },
    }),
    edgeEnvironment(),
  );
  assert.equal(duplicateSyncResponse.status, 202);
  assert.equal((await duplicateSyncResponse.json() as Record<string, unknown>).replayed, true);
  assert.equal(transportRequests.length, 7);
  assert.equal(budgetState.get("global:jobs")?.reserved, 1);

  const jobResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/jobs/${jobId}`),
    edgeEnvironment(),
  );
  const job = await jobResponse.json() as Record<string, unknown>;
  assert.equal(jobResponse.status, 200);
  assert.equal(job.status, "complete");

  const sourceResponse = await edgeWorker.fetch(
    ownerRequest("/api/v1/sources"),
    edgeEnvironment(),
  );
  const listedSources = await sourceResponse.json() as Array<Record<string, unknown>>;
  assert.equal(listedSources[0]?.latestSnapshotId, snapshotId);

  const snapshotsResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/snapshots`),
    edgeEnvironment(),
  );
  const sourceSnapshots = await snapshotsResponse.json() as Array<Record<string, unknown>>;
  const snapshot = sourceSnapshots.find((item) => item.snapshotId === snapshotId)!;
  assert.equal(snapshot.status, "committed");
  assert.equal(snapshot.coverageStatus, "complete");

  const documentsResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/snapshots/${snapshotId}/documents`),
    edgeEnvironment(),
  );
  const documentsResult = await documentsResponse.json() as {
    snapshotId: string;
    documents: Array<{ id: string; sourcePath: string; sha256: string; sizeBytes: number }>;
  };
  assert.equal(documentsResult.snapshotId, snapshotId);
  assert.equal(documentsResult.documents.length, 5);
  for (const document of documentsResult.documents) {
    const documentResponse = await edgeWorker.fetch(
      ownerRequest(`/api/v1/snapshots/${snapshotId}/documents/${document.id}`),
      edgeEnvironment(),
    );
    const documentBytes = new Uint8Array(await documentResponse.arrayBuffer());
    assert.equal(documentResponse.status, 200);
    assert.equal(sha256(documentBytes), document.sha256);
    assert.deepEqual(documentBytes, markdownByPath.get(document.sourcePath));
    assert.equal(documentBytes.byteLength, document.sizeBytes);
  }

  const combinedResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/snapshots/${snapshotId}/artifacts/combined`),
    edgeEnvironment(),
  );
  const combinedBytes = new Uint8Array(await combinedResponse.arrayBuffer());
  const expectedCombined = `${documentsResult.documents.map((document) =>
    `<!-- Source: https://raw.githubusercontent.com/example/handbook/${commitSha}/${document.sourcePath} -->\n\n` +
    new TextDecoder().decode(markdownByPath.get(document.sourcePath)!).trimEnd()
  ).join("\n\n---\n\n")}\n`;
  assert.deepEqual(combinedBytes, new TextEncoder().encode(expectedCombined));
  assert.equal(sha256(combinedBytes), sha256(new TextEncoder().encode(expectedCombined)));

  const manifestResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/snapshots/${snapshotId}/artifacts/manifest`),
    edgeEnvironment(),
  );
  const manifestBytes = new Uint8Array(await manifestResponse.arrayBuffer());
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
    snapshot_id: string;
    documents: Array<{ id: string; path: string; content_sha256: string }>;
  };
  assert.equal(manifest.snapshot_id, snapshotId);
  assert.equal(sha256(manifestBytes), snapshot.manifestSha256);
  assert.equal(manifest.documents[0]?.content_sha256, documentsResult.documents[0]?.sha256);

  const zipResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/snapshots/${snapshotId}/artifacts/zip`),
    edgeEnvironment(),
  );
  const zipBytes = new Uint8Array(await zipResponse.arrayBuffer());
  const zipFiles = readStoredZip(zipBytes);
  assert.equal(sha256(zipBytes), sha256(new Uint8Array(objects.get(`phase2/snapshots/${snapshotId}/bundle.zip`)!)));
  assert.deepEqual(zipFiles.get("manifest.json"), manifestBytes);
  const checksums = new TextDecoder().decode(zipFiles.get("SHA256SUMS"));
  for (const document of manifest.documents) {
    const bytes = zipFiles.get(document.path);
    assert.ok(bytes);
    assert.match(checksums, new RegExp(`${document.content_sha256}  ${document.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  }
  assert.equal(requestOrder.some((entry) => entry.includes("https://") && !entry.startsWith("budget:")), true);

  const displayOnlyUpdate = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Renamed handbook",
        owner: "example",
        repository: "handbook",
        ref: "main",
        paths: documentPaths,
        maxDocuments: 5,
        expectedConfigRevision: registered.configRevision,
        expectedCompatibilityFingerprint: registered.compatibilityFingerprint,
      }),
    }),
    edgeEnvironment(),
  );
  const stillAuthorized = await displayOnlyUpdate.json() as Record<string, unknown>;
  assert.equal(displayOnlyUpdate.status, 200);
  assert.equal(stillAuthorized.permissionStatus, "granted");
  assert.equal(stillAuthorized.configRevision, registered.configRevision);

  const changedPaths = [...documentPaths.slice(0, -1), "docs/new.md"];
  markdownByPath.set("docs/new.md", new TextEncoder().encode("# Updated fixture\n"));
  const scopeUpdate = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Renamed handbook",
        owner: "example",
        repository: "handbook",
        ref: "main",
        paths: changedPaths,
        maxDocuments: 5,
        expectedConfigRevision: registered.configRevision,
        expectedCompatibilityFingerprint: registered.compatibilityFingerprint,
      }),
    }),
    edgeEnvironment(),
  );
  const needsReapproval = await scopeUpdate.json() as Record<string, unknown>;
  assert.equal(scopeUpdate.status, 200);
  assert.equal(needsReapproval.permissionStatus, "pending");
  assert.equal(needsReapproval.rightsStatus, "unknown");
  assert.equal(needsReapproval.configRevision, 2);

  const blockedSync = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/sync`, {
      method: "POST",
      headers: { "idempotency-key": "must-reapprove" },
    }),
    edgeEnvironment(),
  );
  assert.equal(blockedSync.status, 403);
  assert.equal(transportRequests.length, 7);
  const staleApproval = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/permission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        permissionStatus: "granted",
        rightsStatus: "confirmed",
        expectedConfigRevision: registered.configRevision,
        expectedCompatibilityFingerprint: registered.compatibilityFingerprint,
      }),
    }),
    edgeEnvironment(),
  );
  assert.equal(staleApproval.status, 409);
  assert.equal(transportRequests.length, 7);
  const reapproval = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/permission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        permissionStatus: "granted",
        rightsStatus: "confirmed",
        expectedConfigRevision: needsReapproval.configRevision,
        expectedCompatibilityFingerprint: needsReapproval.compatibilityFingerprint,
      }),
    }),
    edgeEnvironment(),
  );
  assert.equal(reapproval.status, 200);

  const secondSyncResponse = await edgeWorker.fetch(
    ownerRequest(`/api/v1/sources/${sourceId}/sync`, {
      method: "POST",
      headers: { "idempotency-key": "offline-run-2" },
    }),
    edgeEnvironment(),
  );
  assert.equal(secondSyncResponse.status, 202);
  const secondSync = await secondSyncResponse.json() as Record<string, unknown>;
  assert.equal(secondSync.status, "complete");
  assert.notEqual(secondSync.snapshotId, snapshotId);
  assert.equal(transportRequests.length, 14);
  assert.equal([...budgetReservations.values()].filter((reservation) =>
    reservation.budgetKey === "global:github_https").length, 14);
  assert.equal(budgetState.get("global:object_puts")?.reserved, 4);
  assert.equal(budgetState.get("global:object_gets")?.reserved, 22);
  assert.equal(budgetState.get("global:jobs")?.reserved, 2);
  assert.ok(budgetState.get("global:object_puts")!.reserved <= 10);
  assert.ok(budgetState.get("global:object_gets")!.reserved <= 40);
  assert.equal([...objects.keys()].length, 4);
  const latestResponse = await edgeWorker.fetch(ownerRequest("/api/v1/sources"), edgeEnvironment());
  const latestSources = await latestResponse.json() as Array<Record<string, unknown>>;
  assert.equal(latestSources[0]?.latestSnapshotId, secondSync.snapshotId);
});

function createFixtureGitHubTransport(failRequest: () => boolean): GuardedHttpTransport {
  const addresses: Record<string, string> = {
    "api.github.com": "140.82.112.3",
    "raw.githubusercontent.com": "185.199.108.133",
  };
  return {
    async resolve(hostname) {
      return [addresses[hostname] ?? "127.0.0.1"];
    },
    async request(url, options) {
      transportRequests.push(url.href);
      requestOrder.push(url.href);
      if (failRequest()) throw new Error("sensitive fixture upstream details");
      let body: Uint8Array;
      let contentType = "text/plain; charset=utf-8";
      if (url.hostname === "api.github.com") {
        body = new TextEncoder().encode(JSON.stringify({ sha: commitSha }));
        contentType = "application/json";
      } else if (url.pathname.endsWith("/LICENSE")) {
        body = licenseBytes;
      } else {
        const path = decodeURIComponent(url.pathname.split(`/${commitSha}/`)[1] ?? "");
        body = markdownByPath.get(path) ?? new TextEncoder().encode("not found");
      }
      return {
        status: 200,
        headers: {
          "content-type": contentType,
          "content-length": String(body.byteLength),
        },
        body,
        remoteAddress: options.pinnedAddress,
        tlsAuthorized: true,
      };
    },
  };
}

function createMemoryObjectIO(): ObjectIO {
  return {
    async put(key, bytes) {
      requestOrder.push(`put:${key}`);
      if (objects.has(key)) throw new Error("object already exists");
      objects.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      const bytes = objects.get(key);
      return bytes ? new Uint8Array(bytes) : null;
    },
  };
}

function createMemorySql(): SqlExecutor {
  return {
    async query(sql, values = []) {
      const statement = sql.replace(/\s+/g, " ").trim().toLowerCase();
      requestOrder.push(`sql:${statement.slice(0, 32)}`);
      if (statement.startsWith("insert into scribe_phase2_sources")) {
        const row = sourceRow({
          source_id: values[0],
          display_name: values[1],
          github_owner: values[2],
          github_repository: values[3],
          git_ref: values[4],
          paths: values[5],
          max_documents: values[6],
          compatibility_fingerprint: values[7],
        });
        sources.set(String(row.source_id), row);
        return { rows: [row] };
      }
      if (statement.startsWith("select * from scribe_phase2_sources order by")) {
        return { rows: [...sources.values()] };
      }
      if (statement.startsWith("select * from scribe_phase2_sources where")) {
        const row = sources.get(String(values[0]));
        return { rows: row ? [row] : [] };
      }
      if (statement.startsWith("update scribe_phase2_sources") &&
        !statement.startsWith("update scribe_phase2_sources as source")) {
        const row = sources.get(String(values[0]));
        if (!row) return { rows: [] };
        if (statement.includes("set permission_status")) {
          if (Number(row.config_revision) !== Number(values[4]) ||
            row.compatibility_fingerprint !== values[5]) return { rows: [] };
          row.permission_status = values[1];
          row.rights_status = values[2];
          row.permission_changed_by = values[3];
        } else {
          if (Number(row.config_revision) !== Number(values[8]) ||
            row.compatibility_fingerprint !== values[9]) return { rows: [] };
          const fingerprintChanged = row.compatibility_fingerprint !== values[7];
          row.display_name = values[1];
          row.github_owner = values[2];
          row.github_repository = values[3];
          row.git_ref = values[4];
          row.paths = values[5];
          row.max_documents = values[6];
          row.compatibility_fingerprint = values[7];
          if (fingerprintChanged) {
            row.config_revision = Number(row.config_revision) + 1;
            row.permission_status = "pending";
            row.rights_status = "unknown";
          }
        }
        row.updated_at = now;
        return { rows: [row] };
      }
      if (statement.startsWith("with authorized_source as materialized") &&
        statement.includes("locked_budget as materialized")) {
        const [jobId, sourceId, idempotencyKey, revision, fingerprint, reservationId] = values;
        const source = sources.get(String(sourceId));
        if (!source || source.permission_status !== "granted" || source.rights_status !== "confirmed" ||
          Number(source.config_revision) !== Number(revision) ||
          source.compatibility_fingerprint !== fingerprint) return { rows: [] };
        if ([...jobs.values()].some((job) =>
          job.source_id === sourceId && job.idempotency_key === idempotencyKey
        )) return { rows: [] };
        if ([...jobs.values()].some((job) =>
          job.source_id === sourceId && ["queued", "running"].includes(String(job.status))
        )) return { rows: [] };
        const budget = budgetState.get("global:jobs")!;
        if (budget.reserved + budget.committed + 1 > budget.limit ||
          budgetReservations.has(String(reservationId))) return { rows: [] };
        budgetReservations.set(String(reservationId), {
          budgetKey: "global:jobs",
          amount: 1,
          state: "reserved",
        });
        budget.reserved += 1;
        const row = jobRow({
          job_id: jobId,
          source_id: sourceId,
          idempotency_key: idempotencyKey,
          config_revision: revision,
          compatibility_fingerprint: fingerprint,
        });
        jobs.set(String(jobId), row);
        return { rows: [row] };
      }
      if (statement.startsWith("select * from scribe_phase2_jobs where source_id")) {
        const row = [...jobs.values()].find((job) =>
          job.source_id === values[0] && job.idempotency_key === values[1]
        );
        return { rows: row ? [row] : [] };
      }
      if (statement.startsWith("select * from scribe_phase2_jobs where")) {
        const row = jobs.get(String(values[0]));
        return { rows: row ? [row] : [] };
      }
      if (statement.startsWith("update scribe_phase2_jobs")) {
        const row = jobs.get(String(values[0]));
        if (!row || !["queued", "running"].includes(String(row.status))) return { rows: [] };
        row.status = values[1];
        row.error_code = values[2];
        row.updated_at = now;
        return { rows: [row] };
      }
      if (statement.startsWith("with authorized_source as materialized")) {
        const [budgetKey, reservationId, amountValue, limitValue, sourceId, revision, fingerprint] = values;
        const amount = Number(amountValue);
        const limit = Number(limitValue);
        const state = budgetState.get(budgetKey);
        const source = sourceId === null ? null : sources.get(String(sourceId));
        if (!state || state.limit !== limit ||
          state.reserved + state.committed + amount > state.limit ||
          budgetReservations.has(String(reservationId)) ||
          (sourceId !== null && (!source || source.permission_status !== "granted" ||
            source.rights_status !== "confirmed" ||
            Number(source.config_revision) !== Number(revision) ||
            source.compatibility_fingerprint !== fingerprint))) return { rows: [] };
        budgetReservations.set(String(reservationId), { budgetKey, amount, state: "reserved" });
        state.reserved += amount;
        requestOrder.push(`budget:${budgetKey}`);
        return { rows: [{ used_count: state.reserved + state.committed }] };
      }
      if (statement.startsWith("with committed as")) {
        const reservation = budgetReservations.get(String(values[0]));
        if (!reservation || reservation.state !== "reserved") return { rows: [] };
        const state = budgetState.get(reservation.budgetKey)!;
        reservation.state = "committed";
        state.reserved -= reservation.amount;
        state.committed += reservation.amount;
        return { rows: [{ budget_key: reservation.budgetKey }] };
      }
      if (statement.startsWith("insert into scribe_phase2_object_receipts")) {
        const [key, , digest] = values;
        if (objectReceipts.has(String(key))) return { rows: [] };
        objectReceipts.set(String(key), { sha256: String(digest), committed_at: null });
        return { rows: [{ object_key: key }] };
      }
      if (statement.startsWith("update scribe_phase2_object_receipts")) {
        const receipt = objectReceipts.get(String(values[0]));
        if (!receipt || receipt.sha256 !== values[1] || receipt.committed_at) return { rows: [] };
        receipt.committed_at = now;
        return { rows: [{ object_key: values[0] }] };
      }
      if (statement.startsWith("select sha256, committed_at from scribe_phase2_object_receipts")) {
        const receipt = objectReceipts.get(String(values[0]));
        return { rows: receipt ? [{ ...receipt }] : [] };
      }
      if (statement.startsWith("insert into scribe_phase2_snapshots")) {
        const [snapshotId, sourceId, jobId, parentSnapshotId, commit, license, coverage, fingerprint, manifestSha, receiptSha] = values;
        const job = jobs.get(String(jobId));
        if (!job || job.status !== "running" || job.source_id !== sourceId) return { rows: [] };
        const row = snapshotRow({
          snapshot_id: snapshotId,
          source_id: sourceId,
          job_id: jobId,
          parent_snapshot_id: parentSnapshotId,
          commit_sha: commit,
          license_identity: license,
          coverage_status: coverage,
          compatibility_fingerprint: fingerprint,
          manifest_sha256: manifestSha,
          receipt_sha256: receiptSha,
        });
        snapshots.set(String(snapshotId), row);
        return { rows: [row] };
      }
      if (statement.startsWith("with eligible as materialized")) {
        const [sourceId, jobId, snapshotId, parentId, revision, fingerprint, receiptSha] = values;
        const source = sources.get(String(sourceId));
        const job = jobs.get(String(jobId));
        const snapshot = snapshots.get(String(snapshotId));
        if (!source || !job || !snapshot || source.latest_snapshot_id !== parentId ||
          Number(source.config_revision) !== Number(revision) ||
          source.compatibility_fingerprint !== fingerprint ||
          source.permission_status !== "granted" || source.rights_status !== "confirmed" ||
          job.status !== "running" || Number(job.config_revision) !== Number(revision) ||
          job.compatibility_fingerprint !== fingerprint || snapshot.status !== "staged" ||
          snapshot.parent_snapshot_id !== parentId || snapshot.receipt_sha256 !== receiptSha ||
          snapshot.coverage_status !== "complete" ||
          snapshot.compatibility_fingerprint !== fingerprint) return { rows: [] };
        snapshot.status = "committed";
        job.status = "complete";
        source.latest_snapshot_id = snapshotId;
        return { rows: [{ ...snapshot }] };
      }
      if (statement.startsWith("select * from scribe_phase2_snapshots where source_id")) {
        return { rows: [...snapshots.values()].filter((row) => row.source_id === values[0]) };
      }
      if (statement.startsWith("select * from scribe_phase2_snapshots where")) {
        const row = snapshots.get(String(values[0]));
        return { rows: row ? [row] : [] };
      }
      throw new Error(`unhandled fixture SQL: ${statement}`);
    },
  };
}

function sourceRow(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    source_id: fields.source_id,
    display_name: fields.display_name,
    github_owner: fields.github_owner,
    github_repository: fields.github_repository,
    git_ref: fields.git_ref,
    paths: typeof fields.paths === "string" ? JSON.parse(fields.paths) : fields.paths,
    max_documents: fields.max_documents,
    permission_status: fields.permission_status ?? "pending",
    rights_status: fields.rights_status ?? "unknown",
    config_revision: fields.config_revision ?? 1,
    compatibility_fingerprint: fields.compatibility_fingerprint,
    latest_snapshot_id: fields.latest_snapshot_id ?? null,
    created_at: now,
    updated_at: now,
  };
}

function jobRow(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    job_id: fields.job_id,
    source_id: fields.source_id,
    idempotency_key: fields.idempotency_key,
    status: fields.status ?? "queued",
    config_revision: fields.config_revision,
    compatibility_fingerprint: fields.compatibility_fingerprint,
    error_code: fields.error_code ?? null,
    created_at: now,
    updated_at: now,
  };
}

function snapshotRow(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    snapshot_id: fields.snapshot_id,
    source_id: fields.source_id,
    job_id: fields.job_id,
    parent_snapshot_id: fields.parent_snapshot_id ?? null,
    commit_sha: fields.commit_sha,
    license_identity: fields.license_identity,
    coverage_status: fields.coverage_status,
    compatibility_fingerprint: fields.compatibility_fingerprint,
    manifest_sha256: fields.manifest_sha256,
    receipt_sha256: fields.receipt_sha256,
    status: fields.status ?? "staged",
    created_at: now,
  };
}

function ownerRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", "fixture-access-assertion");
  return new Request(`https://personal.example${path}`, { ...init, headers });
}

function edgeEnvironment() {
  return {
    ACCESS_ISSUER: "https://team.cloudflareaccess.com",
    ACCESS_AUDIENCE: "personal-audience",
    OWNER_IDENTITY: ownerIdentity,
    NEON_FUNCTION_ORIGIN: "https://branch.neon.tech",
    NEON_SERVICE_TOKEN: serviceToken,
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
