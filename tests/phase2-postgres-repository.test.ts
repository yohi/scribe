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

test("job claim has one concurrent winner", async () => {
  const { db, calls } = makeDb([{
    job_id: "job-1",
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
  const job = await repository.createJob({
    jobId: "job-1",
    sourceId: "source-1",
    idempotencyKey: "request-1",
    configRevision: 1,
    compatibilityFingerprint: "a".repeat(64),
  });

  assert.equal(job.status, "queued");
  assert.match(calls[0]!.sql, /INSERT INTO scribe_phase2_jobs/i);
  assert.match(calls[0]!.sql, /ON CONFLICT/i);
  assert.match(calls[0]!.sql, /permission_status\s*=\s*'granted'/i);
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

test("snapshot promotion requires compatible complete receipt", async () => {
  const { db, calls } = makeDb([{ latest_snapshot_id: "snapshot-1" }]);
  const repository = new Phase2PostgresRepository(db);
  await repository.promoteSnapshot("source-1", "snapshot-1");

  assert.match(calls[0]!.sql, /coverage_status\s*=\s*'complete'/i);
  assert.match(calls[0]!.sql, /rights_status\s*=\s*'confirmed'/i);
  assert.match(calls[0]!.sql, /compatibility_fingerprint/i);
  assert.match(calls[0]!.sql, /receipt_sha256/i);
  assert.match(calls[0]!.sql, /permission_status\s*=\s*'granted'/i);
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
