import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { SqlExecutor } from "../src/phase1/postgres-adapters.ts";
import {
  Phase2PostgresRepository,
  type NewPhase2Source,
} from "../src/phase2/postgres-repository.ts";

function makeDb(result: Record<string, unknown>[] = [{ ok: true }]) {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: SqlExecutor = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      return { rows: result };
    },
  };
  return { db, calls };
}

const source: NewPhase2Source = {
  sourceId: "source-1",
  displayName: "OpenCode docs",
  owner: "anomalyco",
  repository: "opencode",
  ref: "dev",
  paths: ["services/site/src/docs/content/index.mdx"],
  maxDocuments: 1,
};

test("source permission is explicit", async () => {
  const { db, calls } = makeDb([{
    source_id: "source-1",
    display_name: source.displayName,
    github_owner: source.owner,
    github_repository: source.repository,
    git_ref: source.ref,
    paths: source.paths,
    max_documents: 1,
    permission_status: "pending",
    rights_status: "unknown",
    config_revision: 1,
    compatibility_fingerprint: "a".repeat(64),
    latest_snapshot_id: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  }]);
  const repository = new Phase2PostgresRepository(db);

  const created = await repository.registerSource(source);
  assert.equal(created.permissionStatus, "pending");
  assert.equal(created.rightsStatus, "unknown");
  assert.match(calls[0]!.sql, /permission_status[\s\S]*'pending'/);
  assert.match(calls[0]!.sql, /rights_status[\s\S]*'unknown'/);
});

test("source registration and updates reject Git refs and paths unsupported by the provider", async () => {
  for (const invalid of [
    { ref: "feature//branch" },
    { ref: "feature@{1}" },
    { ref: "feature branch" },
    { ref: "feature~1" },
    { ref: "feature^1" },
    { ref: "feature:topic" },
    { ref: "feature?query" },
    { ref: "feature*glob" },
    { paths: ["LICENSE"] },
  ]) {
    const { db, calls } = makeDb();
    const repository = new Phase2PostgresRepository(db);
    const invalidSource = { ...source, ...invalid };

    await assert.rejects(repository.registerSource(invalidSource));
    await assert.rejects(repository.updateSource("source-1", {
      ...invalidSource,
      expectedConfigRevision: 1,
      expectedCompatibilityFingerprint: "a".repeat(64),
    }));
    assert.deepEqual(calls, []);
  }
});

test("source update invalidates approval only when acquisition fingerprint changes and is revision-bound", async () => {
  const { db, calls } = makeDb([{
    source_id: "source-1",
    display_name: "Renamed",
    github_owner: source.owner,
    github_repository: source.repository,
    git_ref: source.ref,
    paths: source.paths,
    max_documents: 1,
    permission_status: "granted",
    rights_status: "confirmed",
    config_revision: 1,
    compatibility_fingerprint: "a".repeat(64),
    latest_snapshot_id: "snapshot-old",
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  }]);
  const repository = new Phase2PostgresRepository(db);

  await repository.updateSource("source-1", {
    ...source,
    expectedConfigRevision: 1,
    expectedCompatibilityFingerprint: "a".repeat(64),
  });
  const sql = calls[0]!.sql;
  assert.match(sql, /permission_status\s*=\s*CASE[\s\S]*compatibility_fingerprint/i);
  assert.match(sql, /rights_status\s*=\s*CASE[\s\S]*'unknown'/i);
  assert.match(sql, /WHERE source_id\s*=\s*\$1[\s\S]*config_revision\s*=\s*\$9[\s\S]*compatibility_fingerprint\s*=\s*\$10/i);
  assert.deepEqual(calls[0]!.values.slice(8), [1, "a".repeat(64)]);
});

test("permission confirmation is bound to the source revision and fingerprint", async () => {
  const { db, calls } = makeDb([{
    source_id: "source-1",
    display_name: source.displayName,
    github_owner: source.owner,
    github_repository: source.repository,
    git_ref: source.ref,
    paths: source.paths,
    max_documents: 1,
    permission_status: "granted",
    rights_status: "confirmed",
    config_revision: 1,
    compatibility_fingerprint: "a".repeat(64),
    latest_snapshot_id: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  }]);
  const repository = new Phase2PostgresRepository(db);

  await repository.setSourcePermission(
    "source-1", "granted", "confirmed", "owner@example.com", 1, "a".repeat(64),
  );

  assert.match(calls[0]!.sql, /config_revision\s*=\s*\$5/i);
  assert.match(calls[0]!.sql, /compatibility_fingerprint\s*=\s*\$6/i);
  assert.deepEqual(calls[0]!.values.slice(4), [1, "a".repeat(64)]);
});

test("source fingerprint sorts Unicode paths using the fixed English collation", async () => {
  const paths = ["é.md", "z.md"];
  const { db, calls } = makeDb([{
    source_id: "source-1",
    display_name: "OpenCode docs",
    github_owner: "anomalyco",
    github_repository: "opencode",
    git_ref: "dev",
    paths,
    max_documents: 2,
    permission_status: "pending",
    rights_status: "unknown",
    config_revision: 1,
    compatibility_fingerprint: "a".repeat(64),
    latest_snapshot_id: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  }]);
  const repository = new Phase2PostgresRepository(db);
  await repository.registerSource({ ...source, paths, maxDocuments: 2 });

  const canonical = JSON.stringify({
    schema: 1,
    provider: "github-document",
    owner: "anomalyco",
    repository: "opencode",
    ref: "dev",
    paths: [...paths].sort((left, right) => left.localeCompare(right, "en")),
    maxDocuments: 2,
    normalization: "lf-v1",
  });
  assert.equal(calls[0]!.values[7], createHash("sha256").update(canonical).digest("hex"));
});

test("idempotent job claim reserves job budget and records identity in one SQL statement", async () => {
  const { db, calls } = makeDb([{
    job_id: "job-new",
    source_id: "source-1",
    idempotency_key: "request-1",
    status: "queued",
    config_revision: 1,
    compatibility_fingerprint: "a".repeat(64),
    error_code: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  }]);
  const repository = new Phase2PostgresRepository(db);
  const claim = await repository.claimJob({
    jobId: "job-new",
    sourceId: "source-1",
    idempotencyKey: "request-1",
    configRevision: 1,
    compatibilityFingerprint: "a".repeat(64),
  });

  assert.equal(claim.outcome, "created");
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /authorized_source AS MATERIALIZED/i);
  assert.match(calls[0]!.sql, /FOR SHARE/i);
  assert.match(calls[0]!.sql, /FOR UPDATE/i);
  assert.match(calls[0]!.sql, /global:jobs/i);
  assert.match(calls[0]!.sql, /budget\.reserved_count\s*\+\s*budget\.committed_count\s*\+\s*1\s*<=\s*budget\.limit_count/i);
  assert.match(calls[0]!.sql, /ON CONFLICT\s*\(reservation_id\)\s*DO NOTHING/i);
  assert.match(calls[0]!.sql, /ON CONFLICT\s*\(source_id, idempotency_key\)\s*DO NOTHING/i);
  assert.match(
    calls[0]!.sql,
    /reserved_count\s*\+\s*budget\.committed_count\s*\+\s*1\s*<=\s*budget\.limit_count\s+AND\s+NOT EXISTS\s*\([\s\S]*status IN \('queued', 'running'\)/i,
  );
  assert.match(calls[0]!.sql, /permission_status\s*=\s*'granted'/i);
  assert.match(calls[0]!.sql, /rights_status\s*=\s*'confirmed'/i);
  assert.match(calls[0]!.sql, /config_revision\s*=\s*\$4/i);
  assert.match(calls[0]!.sql, /compatibility_fingerprint\s*=\s*\$5/i);
  assert.match(
    calls[0]!.sql,
    /source\.compatibility_fingerprint\s*=\s*\$5\s+AND\s+NOT EXISTS\s*\([\s\S]*status IN \('queued', 'running'\)/i,
  );
});

test("job claim returns conflict for a different key while the source has an active job", async () => {
  const activeJob = {
    job_id: "job-active",
    source_id: "source-1",
    idempotency_key: "active-key",
    status: "running",
    config_revision: 1,
    compatibility_fingerprint: "a".repeat(64),
    error_code: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
  };
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: SqlExecutor = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (/INSERT INTO scribe_phase2_jobs/i.test(sql)) return { rows: [] };
      if (/idempotency_key = \$2/i.test(sql)) return { rows: [] };
      if (/SELECT \* FROM scribe_phase2_sources WHERE source_id = \$1/i.test(sql)) {
        return { rows: [{
          source_id: "source-1",
          display_name: "OpenCode docs",
          github_owner: "anomalyco",
          github_repository: "opencode",
          git_ref: "dev",
          paths: ["services/site/src/docs/content/index.mdx"],
          max_documents: 1,
          permission_status: "granted",
          rights_status: "confirmed",
          config_revision: 1,
          compatibility_fingerprint: "a".repeat(64),
          latest_snapshot_id: null,
          created_at: "2026-11-29T00:00:00Z",
          updated_at: "2026-11-29T00:00:00Z",
        }] };
      }
      if (/status IN \('queued', 'running'\)/i.test(sql)) return { rows: [activeJob] };
      throw new Error("unexpected query");
    },
  };
  const repository = new Phase2PostgresRepository(db);

  const claim = await repository.claimJob({
    jobId: "job-new",
    sourceId: "source-1",
    idempotencyKey: "different-key",
    configRevision: 1,
    compatibilityFingerprint: "a".repeat(64),
  });

  assert.deepEqual(claim, { outcome: "conflict" });
  assert.equal(calls.length, 4);
  assert.match(calls[3]!.sql, /source_id\s*=\s*\$1[\s\S]*status IN \('queued', 'running'\)/i);
});

test("budget reservation is atomic and durable", async () => {
  const { db, calls } = makeDb([{ reservation_id: "reservation-1", used_count: 1 }]);
  const repository = new Phase2PostgresRepository(db);
  await repository.reserveBudget({
    reservationId: "reservation-1",
    budgetKey: "github_https",
    amount: 1,
    limit: 20,
  });

  assert.match(calls[0]!.sql, /FOR UPDATE/i);
  assert.match(
    calls[0]!.sql,
    /budget\.reserved_count\s*\+\s*budget\.committed_count\s*\+\s*\$3\s*<=\s*budget\.limit_count/i,
  );
  assert.match(calls[0]!.sql, /ON CONFLICT\s*\(reservation_id\)\s*DO NOTHING/i);
  assert.deepEqual(calls[0]!.values.slice(0, 3), ["github_https", "reservation-1", 1]);
});

test("GitHub request reservation is conditional on current source permission and version", async () => {
  const { db, calls } = makeDb([{ used_count: 1 }]);
  const repository = new Phase2PostgresRepository(db);

  await repository.reserveBudget({
    reservationId: "https-request-1",
    budgetKey: "github_https",
    amount: 1,
    limit: 20,
    authorization: {
      sourceId: "source-1",
      configRevision: 4,
      compatibilityFingerprint: "a".repeat(64),
    },
  });

  assert.match(calls[0]!.sql, /authorized_source AS MATERIALIZED/i);
  assert.match(calls[0]!.sql, /FOR SHARE/i);
  assert.match(calls[0]!.sql, /permission_status = 'granted'/i);
  assert.match(calls[0]!.sql, /rights_status = 'confirmed'/i);
  assert.deepEqual(calls[0]!.values.slice(4), ["source-1", 4, "a".repeat(64)]);
});

test("snapshot, job completion, and latest promotion finalize in one guarded SQL operation", async () => {
  const { db, calls } = makeDb([{
    snapshot_id: "snapshot-1",
    source_id: "source-1",
    job_id: "job-1",
    parent_snapshot_id: "previous",
    commit_sha: "c".repeat(40),
    license_identity: "MIT",
    coverage_status: "complete",
    compatibility_fingerprint: "a".repeat(64),
    manifest_sha256: "d".repeat(64),
    receipt_sha256: "b".repeat(64),
    status: "committed",
    created_at: "2026-11-29T00:00:00Z",
  }]);
  const repository = new Phase2PostgresRepository(db);

  await repository.finalizeSnapshot({
    sourceId: "source-1",
    jobId: "job-1",
    snapshotId: "snapshot-1",
    expectedParentSnapshotId: "previous",
    configRevision: 2,
    compatibilityFingerprint: "a".repeat(64),
    receiptSha256: "b".repeat(64),
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /FOR UPDATE OF source, job, snapshot/i);
  assert.match(calls[0]!.sql, /UPDATE scribe_phase2_snapshots[\s\S]*status = 'committed'/i);
  assert.match(calls[0]!.sql, /UPDATE scribe_phase2_sources[\s\S]*latest_snapshot_id/i);
  assert.match(calls[0]!.sql, /UPDATE scribe_phase2_jobs[\s\S]*status = 'complete'/i);
  assert.match(calls[0]!.sql, /latest_snapshot_id IS NOT DISTINCT FROM/i);
  assert.match(calls[0]!.sql, /permission_status = 'granted'/i);
  assert.match(calls[0]!.sql, /rights_status = 'confirmed'/i);
});

test("phase2 schema leaves phase1 tables unchanged", () => {
  const schema = readFileSync(new URL("../src/phase1/postgres-schema.sql", import.meta.url), "utf8");
  const phase1 = schema.split("-- Phase 2 additive schema")[0];
  assert.match(phase1, /scribe_phase1_approvals/);
  assert.match(phase1, /scribe_phase1_jobs/);
  assert.match(phase1, /scribe_phase1_probe_budget/);
  assert.match(phase1, /scribe_phase1_object_reservations/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS scribe_phase2_sources/);
});
