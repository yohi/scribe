import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { SqlExecutor } from "../phase1/postgres-adapters.ts";
import { validateGitHubSource } from "../phase1/github-document-provider.ts";
import type {
  BudgetRepository,
  BudgetReservation,
  CoverageStatus,
  FinalizePhase2Snapshot,
  JobRepository,
  NewPhase2Job,
  NewPhase2Snapshot,
  NewPhase2Source,
  ObjectReceipt,
  ObjectReceiptRepository,
  Phase2Job,
  Phase2JobClaim,
  Phase2JobStatus,
  Phase2Snapshot,
  PermissionStatus,
  RightsStatus,
  SnapshotRepository,
  SourceRecord,
  SourceRepository,
  UpdatePhase2Source,
} from "./model.ts";

type Row = Record<string, unknown>;

export class Phase2PostgresRepository implements
SourceRepository, JobRepository, SnapshotRepository, BudgetRepository, ObjectReceiptRepository {
  private readonly db: SqlExecutor;

  constructor(db: SqlExecutor) {
    this.db = db;
  }

  async registerSource(input: NewPhase2Source): Promise<SourceRecord> {
    validateSource(input);
    const fingerprint = fingerprintSource(input);
    const result = await this.db.query(
      `INSERT INTO scribe_phase2_sources
        (source_id, display_name, github_owner, github_repository, git_ref, paths,
         max_documents, permission_status, rights_status, config_revision,
         compatibility_fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'pending', 'unknown', 1, $8)
       RETURNING *`,
      [
        input.sourceId,
        input.displayName,
        input.owner,
        input.repository,
        input.ref,
        JSON.stringify(input.paths),
        input.maxDocuments,
        fingerprint,
      ],
    );
    return mapSource(requiredRow(result.rows[0], "source registration failed"));
  }

  async getSource(sourceId: string): Promise<SourceRecord | null> {
    validateId(sourceId, "source ID");
    const result = await this.db.query(
      "SELECT * FROM scribe_phase2_sources WHERE source_id = $1",
      [sourceId],
    );
    return result.rows[0] ? mapSource(result.rows[0]) : null;
  }

  async listSources(): Promise<SourceRecord[]> {
    const result = await this.db.query(
      "SELECT * FROM scribe_phase2_sources ORDER BY created_at DESC, source_id",
    );
    return result.rows.map(mapSource);
  }

  async updateSource(sourceId: string, update: UpdatePhase2Source): Promise<SourceRecord> {
    validateId(sourceId, "source ID");
    validateExpectedSourceVersion(update.expectedConfigRevision, update.expectedCompatibilityFingerprint);
    validateSource({ ...update, sourceId });
    const fingerprint = fingerprintSource({ ...update, sourceId });
    const result = await this.db.query(
      `UPDATE scribe_phase2_sources
       SET display_name = $2, github_owner = $3, github_repository = $4, git_ref = $5,
           paths = $6::jsonb, max_documents = $7, compatibility_fingerprint = $8,
           config_revision = config_revision + CASE
             WHEN compatibility_fingerprint = $8 THEN 0 ELSE 1 END,
           permission_status = CASE
             WHEN compatibility_fingerprint = $8 THEN permission_status ELSE 'pending' END,
           rights_status = CASE
             WHEN compatibility_fingerprint = $8 THEN rights_status ELSE 'unknown' END,
           updated_at = now()
       WHERE source_id = $1 AND config_revision = $9 AND compatibility_fingerprint = $10
       RETURNING *`,
      [
        sourceId,
        update.displayName,
        update.owner,
        update.repository,
        update.ref,
        JSON.stringify(update.paths),
        update.maxDocuments,
        fingerprint,
        update.expectedConfigRevision,
        update.expectedCompatibilityFingerprint,
      ],
    );
    return mapSource(requiredRow(result.rows[0], "source version conflict or source is unavailable"));
  }

  async setSourcePermission(
    sourceId: string,
    permissionStatus: PermissionStatus,
    rightsStatus: RightsStatus,
    changedBy: string,
    expectedConfigRevision: number,
    expectedCompatibilityFingerprint: string,
  ): Promise<SourceRecord> {
    validateId(sourceId, "source ID");
    validateExpectedSourceVersion(expectedConfigRevision, expectedCompatibilityFingerprint);
    if (!["pending", "granted", "revoked"].includes(permissionStatus) ||
      !["unknown", "confirmed", "restricted"].includes(rightsStatus) ||
      typeof changedBy !== "string" || !changedBy.trim() || changedBy.length > 256) {
      throw new Error("source permission state is invalid");
    }
    const result = await this.db.query(
      `UPDATE scribe_phase2_sources
        SET permission_status = $2, rights_status = $3, updated_at = now(),
            permission_changed_by = $4
        WHERE source_id = $1 AND config_revision = $5 AND compatibility_fingerprint = $6
        RETURNING *`,
      [sourceId, permissionStatus, rightsStatus, changedBy, expectedConfigRevision, expectedCompatibilityFingerprint],
    );
    return mapSource(requiredRow(result.rows[0], "source version conflict or source is unavailable"));
  }

  async claimJob(input: NewPhase2Job): Promise<Phase2JobClaim> {
    validateId(input.jobId, "job ID");
    validateId(input.sourceId, "source ID");
    validateId(input.idempotencyKey, "idempotency key");
    validateExpectedSourceVersion(input.configRevision, input.compatibilityFingerprint);
    const reservationId = `jobkey:${createHash("sha256")
      .update(`${input.sourceId}\0${input.idempotencyKey}`).digest("hex")}`;
    const result = await this.db.query(
      `WITH authorized_source AS MATERIALIZED (
         SELECT source_id
         FROM scribe_phase2_sources
         WHERE source_id = $2 AND permission_status = 'granted' AND rights_status = 'confirmed'
           AND config_revision = $4 AND compatibility_fingerprint = $5
         FOR SHARE
       ),
       locked_budget AS MATERIALIZED (
         SELECT budget_key, limit_count, reserved_count, committed_count
         FROM scribe_phase2_budgets
         WHERE budget_key = 'global:jobs' AND limit_count = 2
         FOR UPDATE
       ),
       reserved AS (
         INSERT INTO scribe_phase2_budget_reservations
           (reservation_id, budget_key, amount, state)
         SELECT $6, budget.budget_key, 1, 'reserved'
         FROM locked_budget AS budget
         JOIN authorized_source ON true
         WHERE budget.reserved_count + budget.committed_count + 1 <= budget.limit_count
           AND NOT EXISTS (
             SELECT 1 FROM scribe_phase2_jobs AS active
             WHERE active.source_id = $2 AND active.status IN ('queued', 'running')
           )
         ON CONFLICT (reservation_id) DO NOTHING
         RETURNING budget_key, amount
       ),
       budget_updated AS (
         UPDATE scribe_phase2_budgets AS budget
         SET reserved_count = budget.reserved_count + reserved.amount, updated_at = now()
         FROM reserved
         WHERE budget.budget_key = reserved.budget_key
         RETURNING budget.budget_key
       ),
       claimed AS (
         INSERT INTO scribe_phase2_jobs
           (job_id, source_id, idempotency_key, status, config_revision, compatibility_fingerprint)
         SELECT $1, source.source_id, $3, 'queued', $4, $5
         FROM scribe_phase2_sources AS source
         JOIN budget_updated ON true
         WHERE source.source_id = $2
           AND source.permission_status = 'granted' AND source.rights_status = 'confirmed'
           AND source.config_revision = $4 AND source.compatibility_fingerprint = $5
           AND NOT EXISTS (
             SELECT 1 FROM scribe_phase2_jobs AS active
             WHERE active.source_id = source.source_id AND active.status IN ('queued', 'running')
           )
         ON CONFLICT (source_id, idempotency_key) DO NOTHING
         RETURNING *, true AS created
       )
       SELECT * FROM claimed`,
      [
        input.jobId,
        input.sourceId,
        input.idempotencyKey,
        input.configRevision,
        input.compatibilityFingerprint,
        reservationId,
      ],
    );
    if (result.rows[0]) return { outcome: "created", job: mapJob(result.rows[0]) };

    const existingResult = await this.db.query(
      `SELECT * FROM scribe_phase2_jobs WHERE source_id = $1 AND idempotency_key = $2`,
      [input.sourceId, input.idempotencyKey],
    );
    if (existingResult.rows[0]) {
      const job = mapJob(existingResult.rows[0]);
      return job.configRevision === input.configRevision &&
        job.compatibilityFingerprint === input.compatibilityFingerprint
        ? { outcome: "existing", job }
        : { outcome: "conflict" };
    }
    const source = await this.getSource(input.sourceId);
    if (!source || source.permissionStatus !== "granted" || source.rightsStatus !== "confirmed" ||
      source.configRevision !== input.configRevision ||
      source.compatibilityFingerprint !== input.compatibilityFingerprint) {
      return { outcome: "unauthorized" };
    }
    const activeResult = await this.db.query(
      `SELECT * FROM scribe_phase2_jobs
       WHERE source_id = $1 AND status IN ('queued', 'running')
       LIMIT 1`,
      [input.sourceId],
    );
    if (activeResult.rows[0]) return { outcome: "conflict" };
    return { outcome: "budget_exhausted" };
  }

  async getJob(jobId: string): Promise<Phase2Job | null> {
    validateId(jobId, "job ID");
    const result = await this.db.query(
      "SELECT * FROM scribe_phase2_jobs WHERE job_id = $1",
      [jobId],
    );
    return result.rows[0] ? mapJob(result.rows[0]) : null;
  }

  async updateJob(
    jobId: string,
    status: Phase2JobStatus,
    errorCode: string | null = null,
  ): Promise<Phase2Job> {
    validateId(jobId, "job ID");
    if (!["queued", "running", "complete", "partial", "failed", "blocked"].includes(status) ||
      (errorCode !== null && !/^[a-z0-9_-]{1,64}$/i.test(errorCode))) {
      throw new Error("job state is invalid");
    }
    const result = await this.db.query(
      `UPDATE scribe_phase2_jobs
       SET status = $2, error_code = $3, updated_at = now()
       WHERE job_id = $1 AND status IN ('queued', 'running')
       RETURNING *`,
      [jobId, status, errorCode],
    );
    return mapJob(requiredRow(result.rows[0], "job transition was rejected"));
  }

  async createSnapshot(input: NewPhase2Snapshot): Promise<Phase2Snapshot> {
    validateId(input.snapshotId, "snapshot ID");
    validateId(input.sourceId, "source ID");
    validateId(input.jobId, "job ID");
    if (!/^[a-f0-9]{40}$/.test(input.commitSha) || !input.licenseIdentity ||
      input.licenseIdentity.length > 512 || !["complete", "partial"].includes(input.coverageStatus) ||
      !isSha256(input.compatibilityFingerprint) || !isSha256(input.manifestSha256) ||
      !isSha256(input.objectReceiptSha256)) {
      throw new Error("snapshot metadata is invalid");
    }
    const result = await this.db.query(
      `INSERT INTO scribe_phase2_snapshots
        (snapshot_id, source_id, job_id, parent_snapshot_id, commit_sha, license_identity,
         coverage_status, compatibility_fingerprint, manifest_sha256, receipt_sha256, status)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'staged'
       WHERE EXISTS (
         SELECT 1 FROM scribe_phase2_jobs
         WHERE job_id = $3 AND source_id = $2 AND status = 'running'
       )
       RETURNING *`,
      [
        input.snapshotId,
        input.sourceId,
        input.jobId,
        input.parentSnapshotId,
        input.commitSha,
        input.licenseIdentity,
        input.coverageStatus,
        input.compatibilityFingerprint,
        input.manifestSha256,
        input.objectReceiptSha256,
      ],
    );
    return mapSnapshot(requiredRow(result.rows[0], "snapshot could not be staged"));
  }

  async finalizeSnapshot(input: FinalizePhase2Snapshot): Promise<Phase2Snapshot> {
    validateId(input.sourceId, "source ID");
    validateId(input.jobId, "job ID");
    validateId(input.snapshotId, "snapshot ID");
    validateExpectedSourceVersion(input.configRevision, input.compatibilityFingerprint);
    if (!isSha256(input.receiptSha256) ||
      (input.expectedParentSnapshotId !== null &&
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.expectedParentSnapshotId))) {
      throw new Error("snapshot finalization metadata is invalid");
    }
    const result = await this.db.query(
      `WITH eligible AS MATERIALIZED (
         SELECT source.source_id, source.latest_snapshot_id, job.job_id, snapshot.snapshot_id
         FROM scribe_phase2_sources AS source
         JOIN scribe_phase2_jobs AS job ON job.source_id = source.source_id
         JOIN scribe_phase2_snapshots AS snapshot ON snapshot.job_id = job.job_id
         WHERE source.source_id = $1
           AND job.job_id = $2 AND job.status = 'running'
           AND job.config_revision = $5 AND job.compatibility_fingerprint = $6
           AND snapshot.snapshot_id = $3 AND snapshot.status = 'staged'
           AND snapshot.receipt_sha256 = $7 AND snapshot.coverage_status = 'complete'
           AND snapshot.compatibility_fingerprint = $6
           AND snapshot.parent_snapshot_id IS NOT DISTINCT FROM $4
           AND source.latest_snapshot_id IS NOT DISTINCT FROM $4
           AND source.config_revision = $5 AND source.compatibility_fingerprint = $6
           AND source.permission_status = 'granted' AND source.rights_status = 'confirmed'
         FOR UPDATE OF source, job, snapshot
       ),
       committed AS (
         UPDATE scribe_phase2_snapshots AS snapshot
         SET status = 'committed', committed_at = now()
         FROM eligible
         WHERE snapshot.snapshot_id = eligible.snapshot_id
           AND snapshot.status = 'staged' AND snapshot.receipt_sha256 = $7
         RETURNING snapshot.*
       ),
       promoted AS (
         UPDATE scribe_phase2_sources AS source
         SET latest_snapshot_id = committed.snapshot_id, updated_at = now()
         FROM committed
         JOIN eligible ON eligible.snapshot_id = committed.snapshot_id
         WHERE source.source_id = $1
           AND source.latest_snapshot_id IS NOT DISTINCT FROM $4
           AND source.config_revision = $5
           AND source.compatibility_fingerprint = $6
           AND source.permission_status = 'granted' AND source.rights_status = 'confirmed'
         RETURNING source.source_id, committed.snapshot_id, eligible.job_id
       ),
       completed AS (
         UPDATE scribe_phase2_jobs AS job
         SET status = 'complete', error_code = NULL, updated_at = now()
         FROM promoted
         WHERE job.job_id = promoted.job_id AND job.status = 'running'
         RETURNING job.job_id
       )
       SELECT committed.*
       FROM completed
       JOIN committed ON committed.job_id = completed.job_id`,
      [
        input.sourceId,
        input.jobId,
        input.snapshotId,
        input.expectedParentSnapshotId,
        input.configRevision,
        input.compatibilityFingerprint,
        input.receiptSha256,
      ],
    );
    return mapSnapshot(requiredRow(result.rows[0], "snapshot finalization conflict"));
  }

  async getSnapshot(snapshotId: string): Promise<Phase2Snapshot | null> {
    validateId(snapshotId, "snapshot ID");
    const result = await this.db.query(
      "SELECT * FROM scribe_phase2_snapshots WHERE snapshot_id = $1",
      [snapshotId],
    );
    return result.rows[0] ? mapSnapshot(result.rows[0]) : null;
  }

  async listSnapshots(sourceId: string): Promise<Phase2Snapshot[]> {
    validateId(sourceId, "source ID");
    const result = await this.db.query(
      "SELECT * FROM scribe_phase2_snapshots WHERE source_id = $1 ORDER BY created_at DESC, snapshot_id",
      [sourceId],
    );
    return result.rows.map(mapSnapshot);
  }

  async reserveBudget(input: BudgetReservation): Promise<void> {
    validateId(input.reservationId, "budget reservation ID");
    if (!/^[a-z][a-z0-9_-]{0,31}(?::[a-z][a-z0-9_-]{0,31})?$/.test(input.budgetKey) ||
      !Number.isSafeInteger(input.amount) || input.amount < 1 ||
      !Number.isSafeInteger(input.limit) || input.limit < input.amount) {
      throw new Error("budget reservation is invalid");
    }
    if (input.authorization) {
      validateId(input.authorization.sourceId, "source ID");
      validateExpectedSourceVersion(
        input.authorization.configRevision,
        input.authorization.compatibilityFingerprint,
      );
    }
    const result = await this.db.query(
      `WITH authorized_source AS MATERIALIZED (
         SELECT source_id
         FROM scribe_phase2_sources
         WHERE source_id = $5 AND permission_status = 'granted' AND rights_status = 'confirmed'
           AND config_revision = $6 AND compatibility_fingerprint = $7
         FOR SHARE
       ),
       locked AS MATERIALIZED (
         SELECT budget_key FROM scribe_phase2_budgets
         WHERE budget_key = $1 AND limit_count = $4
         FOR UPDATE
       ),
       inserted AS (
         INSERT INTO scribe_phase2_budget_reservations
           (reservation_id, budget_key, amount, state)
          SELECT $2, locked.budget_key, $3, 'reserved'
          FROM locked
          JOIN scribe_phase2_budgets AS budget USING (budget_key)
          WHERE budget.reserved_count + budget.committed_count + $3 <= budget.limit_count
            AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM authorized_source))
          ON CONFLICT (reservation_id) DO NOTHING
         RETURNING budget_key, amount
       ),
       updated AS (
         UPDATE scribe_phase2_budgets AS budget
         SET reserved_count = budget.reserved_count + inserted.amount, updated_at = now()
         FROM inserted
         WHERE budget.budget_key = inserted.budget_key
         RETURNING budget.reserved_count
       )
       SELECT reserved_count AS used_count FROM updated`,
      [
        input.budgetKey,
        input.reservationId,
        input.amount,
        input.limit,
        input.authorization?.sourceId ?? null,
        input.authorization?.configRevision ?? null,
        input.authorization?.compatibilityFingerprint ?? null,
      ],
    );
    if (result.rows.length !== 1) throw new Error("persistent budget reservation was denied");
  }

  async commitBudgetReservation(reservationId: string): Promise<void> {
    validateId(reservationId, "budget reservation ID");
    const result = await this.db.query(
      `WITH committed AS (
         UPDATE scribe_phase2_budget_reservations
         SET state = 'committed', committed_at = now()
         WHERE reservation_id = $1 AND state = 'reserved'
         RETURNING budget_key, amount
       )
       UPDATE scribe_phase2_budgets AS budget
       SET reserved_count = budget.reserved_count - committed.amount,
           committed_count = budget.committed_count + committed.amount,
           updated_at = now()
       FROM committed
       WHERE budget.budget_key = committed.budget_key
       RETURNING budget.budget_key`,
      [reservationId],
    );
    if (result.rows.length !== 1) throw new Error("budget reservation could not be committed");
  }

  async reserveObject(key: string, digest: string): Promise<void> {
    validateObjectKey(key);
    if (!isSha256(digest)) throw new Error("object receipt digest is invalid");
    const result = await this.db.query(
      `INSERT INTO scribe_phase2_object_receipts (object_key, reservation_id, sha256)
       VALUES ($1, $2, $3)
       ON CONFLICT (object_key) DO NOTHING
       RETURNING object_key`,
      [key, randomUUID(), digest],
    );
    if (result.rows.length !== 1) throw new Error("object reservation denied");
  }

  async commitObject(key: string, digest: string): Promise<void> {
    validateObjectKey(key);
    if (!isSha256(digest)) throw new Error("object receipt digest is invalid");
    const result = await this.db.query(
      `UPDATE scribe_phase2_object_receipts
       SET committed_at = now()
       WHERE object_key = $1 AND sha256 = $2 AND committed_at IS NULL
       RETURNING object_key`,
      [key, digest],
    );
    if (result.rows.length !== 1) throw new Error("object receipt commit was rejected");
  }

  async getObjectReceipt(key: string): Promise<ObjectReceipt | null> {
    validateObjectKey(key);
    const result = await this.db.query(
      "SELECT sha256, committed_at FROM scribe_phase2_object_receipts WHERE object_key = $1",
      [key],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      sha256: String(row.sha256),
      committed: row.committed_at !== null && row.committed_at !== undefined,
    };
  }
}

export { type NewPhase2Source } from "./model.ts";

function validateSource(input: NewPhase2Source | (UpdatePhase2Source & { sourceId: string })): void {
  validateId(input.sourceId, "source ID");
  if (typeof input.displayName !== "string" || !input.displayName.trim() || input.displayName.length > 128 ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(input.owner) ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(input.repository) ||
    typeof input.ref !== "string" || !Array.isArray(input.paths) ||
    !Number.isSafeInteger(input.maxDocuments)) {
    throw new Error("source configuration is invalid");
  }
  validateGitHubSource({
    owner: input.owner,
    repository: input.repository,
    ref: input.ref,
    paths: input.paths,
    maxDocuments: input.maxDocuments,
  });
}

function validateExpectedSourceVersion(revision: number, fingerprint: string): void {
  if (!Number.isSafeInteger(revision) || revision < 1 || !isSha256(fingerprint)) {
    throw new Error("expected source version is invalid");
  }
}

function fingerprintSource(source: NewPhase2Source): string {
  const canonical = JSON.stringify({
    schema: 1,
    provider: "github-document",
    owner: source.owner.toLowerCase(),
    repository: source.repository.toLowerCase(),
    ref: source.ref,
      paths: [...source.paths].sort(compareGitHubPaths),
    maxDocuments: source.maxDocuments,
    normalization: "lf-v1",
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function compareGitHubPaths(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

function validateId(value: string, name: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new Error(`${name} is invalid`);
  }
}

function validateObjectKey(key: string): void {
  if (typeof key !== "string" || key.length > 512 ||
    !key.startsWith("phase2/snapshots/") ||
    !key.split("/").every((part) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))) {
    throw new Error("object key is invalid");
  }
}

function isSha256(value: string): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function requiredRow(row: Row | undefined, message: string): Row {
  if (!row) throw new Error(message);
  return row;
}

function mapSource(row: Row): SourceRecord {
  return {
    sourceId: String(row.source_id),
    displayName: String(row.display_name),
    owner: String(row.github_owner),
    repository: String(row.github_repository),
    ref: String(row.git_ref),
    paths: parsePaths(row.paths),
    maxDocuments: Number(row.max_documents),
    permissionStatus: row.permission_status as PermissionStatus,
    rightsStatus: row.rights_status as RightsStatus,
    configRevision: Number(row.config_revision),
    compatibilityFingerprint: String(row.compatibility_fingerprint),
    latestSnapshotId: row.latest_snapshot_id === null ? null : String(row.latest_snapshot_id ?? "") || null,
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapJob(row: Row): Phase2Job {
  return {
    jobId: String(row.job_id),
    sourceId: String(row.source_id),
    idempotencyKey: String(row.idempotency_key),
    status: row.status as Phase2JobStatus,
    configRevision: Number(row.config_revision),
    compatibilityFingerprint: String(row.compatibility_fingerprint),
    errorCode: row.error_code === null ? null : String(row.error_code ?? ""),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapSnapshot(row: Row): Phase2Snapshot {
  return {
    snapshotId: String(row.snapshot_id),
    sourceId: String(row.source_id),
    jobId: String(row.job_id),
    parentSnapshotId: row.parent_snapshot_id === null ? null : String(row.parent_snapshot_id ?? "") || null,
    commitSha: String(row.commit_sha),
    licenseIdentity: String(row.license_identity),
    coverageStatus: row.coverage_status as CoverageStatus,
    compatibilityFingerprint: String(row.compatibility_fingerprint),
    manifestSha256: String(row.manifest_sha256),
    objectReceiptSha256: String(row.receipt_sha256),
    status: row.status as "staged" | "committed",
    createdAt: asIso(row.created_at),
  };
}

function parsePaths(value: unknown): string[] {
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
    } catch {
      // Fail closed below.
    }
  }
  throw new Error("stored source paths are invalid");
}

function asIso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) throw new Error("stored timestamp is invalid");
  return date.toISOString();
}
