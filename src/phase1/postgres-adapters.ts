import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ConsumeOnceAuthorization } from "./preflight.ts";
import { isSafeBundlePath } from "./bundle.ts";
import { MAX_CRAWL_PAGES } from "./limits.ts";
import { validateScopedUrl } from "./url.ts";

export interface SqlExecutor {
  query(
    sql: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface CrawlApprovalInput {
  sourceUrl: string;
  pageLimit: number;
  depth: number;
  expiresAt: Date;
  approvedBy: string;
}

export interface IssuedCrawlApproval {
  approvalId: string;
  token: string;
}

export async function issuePostgresCrawlApproval(
  db: SqlExecutor,
  input: CrawlApprovalInput,
): Promise<IssuedCrawlApproval> {
  validateApprovalInput(input);
  const token = randomBytes(32).toString("base64url");
  const approvalId = randomUUID();
  try {
    await db.query(
      `INSERT INTO scribe_phase1_approvals
        (approval_id, token_sha256, approved_source_url, page_limit, depth, expires_at, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        approvalId,
        sha256(token),
        input.sourceUrl,
        input.pageLimit,
        input.depth,
        input.expiresAt,
        input.approvedBy,
      ],
    );
    return { approvalId, token };
  } catch {
    throw new Error("could not persist crawl approval; authorization issuance blocked");
  }
}

export class PostgresConsumeOnceAuthorization implements ConsumeOnceAuthorization {
  private readonly db: SqlExecutor;
  private readonly tokenDigest: string;
  private readonly sourceUrl: string;
  private readonly pageLimit: number;
  private readonly depth: number;
  private consumed = false;

  constructor(
    db: SqlExecutor,
    token: string,
    request: { sourceUrl: string; pageLimit: number; depth: number },
  ) {
    if (typeof token !== "string" || token.length < 16 || token.length > 512) {
      throw new Error("crawl approval token is invalid");
    }
    if (!validateScopedUrl(request.sourceUrl, request.sourceUrl) ||
      !Number.isInteger(request.pageLimit) || request.pageLimit < 1 || request.pageLimit > MAX_CRAWL_PAGES ||
      !Number.isInteger(request.depth) || request.depth < 1 || request.depth > 2) {
      throw new Error("crawl approval request is outside approved limits");
    }
    this.db = db;
    this.tokenDigest = sha256(token);
    this.sourceUrl = request.sourceUrl;
    this.pageLimit = request.pageLimit;
    this.depth = request.depth;
  }

  async consumeOnce(scope?: { sourceUrl: string; pageLimit: number; depth: number }): Promise<void> {
    if (this.consumed) throw new Error("crawl authorization was already consumed");
    if (!scope || scope.sourceUrl !== this.sourceUrl ||
      !Number.isInteger(scope.pageLimit) || scope.pageLimit < 1 || scope.pageLimit > this.pageLimit ||
      !Number.isInteger(scope.depth) || scope.depth < 1 || scope.depth > this.depth) {
      throw new Error("submitted crawl exceeds or differs from the approved authorization scope");
    }
    let result: Awaited<ReturnType<SqlExecutor["query"]>>;
    try {
      result = await this.db.query(
        `UPDATE scribe_phase1_approvals
         SET consumed_at = now()
         WHERE token_sha256 = $1
           AND approved_source_url = $2
           AND page_limit >= $3
           AND depth >= $4
           AND consumed_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > now()
         RETURNING approval_id`,
        [this.tokenDigest, scope.sourceUrl, scope.pageLimit, scope.depth],
      );
    } catch {
      throw new Error("crawl authorization storage is unavailable; operation blocked");
    }
    if (result.rows.length !== 1) {
      throw new Error("crawl authorization is absent, expired, revoked, mismatched, or already consumed");
    }
    this.consumed = true;
  }
}

export interface NewPhase1Job {
  jobId: string;
  sourceUrl: string;
}

export interface StoredPhase1Job {
  job_id: string;
  status: "queued" | "running" | "complete" | "failed" | "blocked";
  source_url: string;
  created_at: string;
  updated_at: string;
  object_key?: string | null;
  bundle_sha256?: string | null;
  error_code?: string | null;
}

export class PostgresJobRepository {
  private readonly db: SqlExecutor;

  constructor(db: SqlExecutor) {
    this.db = db;
  }

  async create(input: NewPhase1Job): Promise<void> {
    if (!input.jobId || input.jobId.length > 128 ||
      !validateScopedUrl(input.sourceUrl, input.sourceUrl)) {
      throw new Error("job metadata is invalid");
    }
    try {
      await this.db.query(
        `INSERT INTO scribe_phase1_jobs (job_id, source_url, status)
         VALUES ($1, $2, 'queued')`,
        [input.jobId, input.sourceUrl],
      );
    } catch {
      throw new Error("could not create job; another job may already be active");
    }
  }

  async markRunning(jobId: string): Promise<void> {
    await this.transition(jobId, "queued", "running");
  }

  async markComplete(jobId: string, objectKey: string, bundleSha256: string): Promise<void> {
    if (!objectKey || objectKey.length > 512 || !isSafeBundlePath(objectKey) ||
      !/^[a-f0-9]{64}$/.test(bundleSha256)) {
      throw new Error("completed job artifact metadata is invalid");
    }
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = 'complete', object_key = $2, bundle_sha256 = $3, updated_at = now()
       WHERE job_id = $1 AND status = 'running'
       RETURNING job_id`,
      [jobId, objectKey, bundleSha256],
    );
    if (result.rows.length !== 1) throw new Error("job completion transition was rejected");
  }

  async markFailed(jobId: string, errorCode: string): Promise<void> {
    if (!/^[a-z0-9_-]{1,64}$/i.test(errorCode)) throw new Error("job error code is invalid");
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = 'failed', error_code = $2, updated_at = now()
       WHERE job_id = $1 AND status IN ('queued', 'running')
       RETURNING job_id`,
      [jobId, errorCode],
    );
    if (result.rows.length !== 1) throw new Error("job failure transition was rejected");
  }

  /** Owner-invoked recovery only; caller must first confirm the worker is no longer active. */
  async failStaleJobs(updatedBefore: Date): Promise<number> {
    if (!(updatedBefore instanceof Date) || !Number.isFinite(updatedBefore.getTime()) ||
      updatedBefore.getTime() >= Date.now()) {
      throw new Error("stale-job recovery cutoff must be a past timestamp");
    }
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = 'failed', error_code = 'stale_timeout', updated_at = now()
       WHERE status IN ('queued', 'running') AND updated_at < $1
       RETURNING job_id`,
      [updatedBefore],
    );
    return result.rows.length;
  }

  async get(jobId: string): Promise<StoredPhase1Job | null> {
    const result = await this.db.query(
      `SELECT job_id, status, source_url, created_at, updated_at, object_key, bundle_sha256, error_code
       FROM scribe_phase1_jobs WHERE job_id = $1`,
      [jobId],
    );
    return (result.rows[0] as unknown as StoredPhase1Job | undefined) ?? null;
  }

  private async transition(
    jobId: string,
    from: "queued" | "running",
    to: "running",
  ): Promise<void> {
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = $3, updated_at = now()
       WHERE job_id = $1 AND status = $2
       RETURNING job_id`,
      [jobId, from, to],
    );
    if (result.rows.length !== 1) throw new Error("job state transition was rejected");
  }
}

function validateApprovalInput(input: CrawlApprovalInput): void {
  if (!validateScopedUrl(input.sourceUrl, input.sourceUrl) ||
    !Number.isInteger(input.pageLimit) || input.pageLimit < 1 || input.pageLimit > MAX_CRAWL_PAGES ||
    !Number.isInteger(input.depth) || input.depth < 1 || input.depth > 2 ||
    !(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime()) ||
    input.expiresAt.getTime() <= Date.now() ||
    typeof input.approvedBy !== "string" || !input.approvedBy.trim() || input.approvedBy.length > 256) {
    throw new Error("crawl approval metadata is invalid");
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
