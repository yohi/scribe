import { createHash, randomBytes, randomUUID } from "node:crypto";
import { buildBundle, verifyBundle, type BundleInput } from "./bundle.ts";
import { createStoredZip, readStoredZip } from "./zip.ts";
import {
  GITHUB_DOCUMENT_COMMIT,
  GITHUB_DOCUMENT_PATHS,
  GITHUB_DOCUMENT_PROVIDER,
  GITHUB_DOCUMENT_REPOSITORY_URL,
  GITHUB_DOCUMENT_SOURCE_IDENTITY,
  GITHUB_LICENSE_PATH,
  type GitHubDocumentSourceResult,
} from "./github-document-provider.ts";
import type { ObjectIO } from "./reserved-storage.ts";
import type { SqlExecutor, StoredPhase1Job } from "./postgres-adapters.ts";
import { RESERVED_OBJECT_PREFIX } from "./reserved-storage.ts";

export const GITHUB_DOCUMENT_JOB_ID = "phase1e-opencode-github";
export const GITHUB_DOCUMENT_ARTIFACT_KEY = `${RESERVED_OBJECT_PREFIX}opencode-github-phase1e.zip`;
export const GITHUB_DOCUMENT_PAGE_LIMIT = 5;
export const GITHUB_DOCUMENT_DEPTH = 1;
const MAX_APPROVAL_LIFETIME_MS = 15 * 60 * 1_000;

export interface GitHubApprovalScope {
  sourceUrl: string;
  pageLimit: number;
  depth: number;
}

export interface GitHubDocumentAuthorization {
  consumeOnce(scope?: GitHubApprovalScope): Promise<void>;
}

export interface GitHubDocumentJobs {
  create(input: { jobId: string; sourceUrl: string }): Promise<void>;
  markRunning(jobId: string): Promise<void>;
  markComplete(jobId: string, objectKey: string, bundleSha256: string): Promise<void>;
  markFailed(jobId: string, errorCode: string): Promise<void>;
  get(jobId: string): Promise<StoredPhase1Job | null>;
}

export interface GitHubDocumentAcquisitionDependencies {
  jobs: GitHubDocumentJobs;
  authorize(token: string): GitHubDocumentAuthorization;
  createProvider(): Pick<{ acquire(): Promise<GitHubDocumentSourceResult> }, "acquire">;
  reserveJobRow(): Promise<unknown>;
  storage: ObjectIO;
  now?: () => Date;
}

export async function issueGitHubDocumentApproval(
  db: SqlExecutor,
  input: { expiresAt: Date; approvedBy: string },
): Promise<{ approvalId: string; token: string }> {
  const now = Date.now();
  if (!(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime()) ||
    input.expiresAt.getTime() <= now || input.expiresAt.getTime() > now + MAX_APPROVAL_LIFETIME_MS ||
    typeof input.approvedBy !== "string" || !/^[A-Za-z0-9._@-]{1,128}$/.test(input.approvedBy)) {
    throw new Error("GitHub approval expiry or owner identity is invalid");
  }
  const reserved = await db.query(
    `UPDATE scribe_phase1_probe_budget
     SET used_count = used_count + 1
     WHERE budget_key = 'db_test_rows' AND used_count < max_count
     RETURNING used_count`,
  );
  if (reserved.rows.length !== 1) throw new Error("persistent DB row budget exhausted before GitHub approval issuance");

  const token = randomToken();
  const approvalId = randomId();
  try {
    await db.query(
      `INSERT INTO scribe_phase1_approvals
        (approval_id, token_sha256, approved_source_url, page_limit, depth, expires_at, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        approvalId,
        sha256String(token),
        GITHUB_DOCUMENT_SOURCE_IDENTITY,
        GITHUB_DOCUMENT_PAGE_LIMIT,
        GITHUB_DOCUMENT_DEPTH,
        input.expiresAt,
        input.approvedBy,
      ],
    );
  } catch {
    throw new Error("could not persist fixed GitHub approval; issuance blocked");
  }
  return { approvalId, token };
}

export class PostgresGitHubDocumentAuthorization implements GitHubDocumentAuthorization {
  private readonly db: SqlExecutor;
  private readonly tokenDigest: string;
  private consumed = false;

  constructor(db: SqlExecutor, token: string) {
    if (typeof token !== "string" || token.length < 16 || token.length > 512) {
      throw new Error("GitHub approval token is invalid");
    }
    this.db = db;
    this.tokenDigest = sha256String(token);
  }

  async consumeOnce(scope?: GitHubApprovalScope): Promise<void> {
    if (this.consumed) throw new Error("GitHub approval was already consumed");
    if (!scope || scope.sourceUrl !== GITHUB_DOCUMENT_SOURCE_IDENTITY ||
      scope.pageLimit !== GITHUB_DOCUMENT_PAGE_LIMIT || scope.depth !== GITHUB_DOCUMENT_DEPTH) {
      throw new Error("GitHub approval scope differs from fixed provider identity");
    }
    let result: Awaited<ReturnType<SqlExecutor["query"]>>;
    try {
      result = await this.db.query(
        `UPDATE scribe_phase1_approvals
         SET consumed_at = now()
         WHERE token_sha256 = $1
           AND approved_source_url = $2
           AND page_limit = $3
           AND depth = $4
           AND consumed_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > now()
         RETURNING approval_id`,
        [this.tokenDigest, GITHUB_DOCUMENT_SOURCE_IDENTITY, GITHUB_DOCUMENT_PAGE_LIMIT, GITHUB_DOCUMENT_DEPTH],
      );
    } catch {
      throw new Error("GitHub approval storage is unavailable; acquisition blocked");
    }
    if (result.rows.length !== 1) {
      throw new Error("GitHub approval is absent, expired, revoked, mismatched, or already consumed");
    }
    this.consumed = true;
  }
}

export class GitHubDocumentJobRepository implements GitHubDocumentJobs {
  private readonly db: SqlExecutor;

  constructor(db: SqlExecutor) {
    this.db = db;
  }

  async create(input: { jobId: string; sourceUrl: string }): Promise<void> {
    if (input.jobId !== GITHUB_DOCUMENT_JOB_ID || input.sourceUrl !== GITHUB_DOCUMENT_SOURCE_IDENTITY) {
      throw new Error("GitHub Job metadata differs from fixed source identity");
    }
    try {
      await this.db.query(
        `INSERT INTO scribe_phase1_jobs (job_id, source_url, status)
         VALUES ($1, $2, 'queued')`,
        [GITHUB_DOCUMENT_JOB_ID, GITHUB_DOCUMENT_SOURCE_IDENTITY],
      );
    } catch {
      throw new Error("fixed GitHub Job already exists or could not be created");
    }
  }

  async markRunning(jobId: string): Promise<void> {
    await this.transition(jobId, "queued", "running");
  }

  async markComplete(jobId: string, objectKey: string, bundleSha256: string): Promise<void> {
    if (jobId !== GITHUB_DOCUMENT_JOB_ID || objectKey !== GITHUB_DOCUMENT_ARTIFACT_KEY ||
      !/^[a-f0-9]{64}$/.test(bundleSha256)) {
      throw new Error("GitHub Job completion metadata differs from fixed artifact identity");
    }
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = 'complete', object_key = $2, bundle_sha256 = $3, updated_at = now()
       WHERE job_id = $1 AND source_url = $4 AND status = 'running'
       RETURNING job_id`,
      [GITHUB_DOCUMENT_JOB_ID, GITHUB_DOCUMENT_ARTIFACT_KEY, bundleSha256, GITHUB_DOCUMENT_SOURCE_IDENTITY],
    );
    if (result.rows.length !== 1) throw new Error("GitHub Job completion transition was rejected");
  }

  async markFailed(jobId: string, errorCode: string): Promise<void> {
    if (jobId !== GITHUB_DOCUMENT_JOB_ID || !/^[a-z0-9_-]{1,64}$/i.test(errorCode)) {
      throw new Error("GitHub Job failure metadata is invalid");
    }
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = 'failed', error_code = $2, updated_at = now()
       WHERE job_id = $1 AND source_url = $3 AND status IN ('queued', 'running')
       RETURNING job_id`,
      [GITHUB_DOCUMENT_JOB_ID, errorCode, GITHUB_DOCUMENT_SOURCE_IDENTITY],
    );
    if (result.rows.length !== 1) throw new Error("GitHub Job failure transition was rejected");
  }

  async get(jobId: string): Promise<StoredPhase1Job | null> {
    if (jobId !== GITHUB_DOCUMENT_JOB_ID) return null;
    const result = await this.db.query(
      `SELECT job_id, status, source_url, created_at, updated_at, object_key, bundle_sha256, error_code
       FROM scribe_phase1_jobs WHERE job_id = $1 AND source_url = $2`,
      [GITHUB_DOCUMENT_JOB_ID, GITHUB_DOCUMENT_SOURCE_IDENTITY],
    );
    return (result.rows[0] as unknown as StoredPhase1Job | undefined) ?? null;
  }

  private async transition(jobId: string, from: "queued" | "running", to: "running"): Promise<void> {
    if (jobId !== GITHUB_DOCUMENT_JOB_ID) throw new Error("GitHub Job ID differs from fixed identity");
    const result = await this.db.query(
      `UPDATE scribe_phase1_jobs
       SET status = $3, updated_at = now()
       WHERE job_id = $1 AND source_url = $4 AND status = $2
       RETURNING job_id`,
      [GITHUB_DOCUMENT_JOB_ID, from, to, GITHUB_DOCUMENT_SOURCE_IDENTITY],
    );
    if (result.rows.length !== 1) throw new Error("GitHub Job state transition was rejected");
  }
}

export function createGitHubDocumentAcquisition(dependencies: GitHubDocumentAcquisitionDependencies) {
  let attempted = false;
  const now = dependencies.now ?? (() => new Date());

  return {
    async acquire(token: string): Promise<Record<string, unknown>> {
      if (attempted) return failedResult("job_already_attempted");
      attempted = true;
      if (typeof token !== "string" || token.length < 16 || token.length > 512) {
        return failedResult("authorization_invalid");
      }
      let jobCreated = false;
      let providerResult: GitHubDocumentSourceResult | undefined;
      try {
        const authorization = dependencies.authorize(token);
        await authorization.consumeOnce({
          sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY,
          pageLimit: GITHUB_DOCUMENT_PAGE_LIMIT,
          depth: GITHUB_DOCUMENT_DEPTH,
        });
        await dependencies.reserveJobRow();
        await dependencies.jobs.create({
          jobId: GITHUB_DOCUMENT_JOB_ID,
          sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY,
        });
        jobCreated = true;
        await dependencies.jobs.markRunning(GITHUB_DOCUMENT_JOB_ID);
        providerResult = await dependencies.createProvider().acquire();
        validateSourceResult(providerResult);
        const createdAt = now().toISOString();
        const failedFiles = normalizeFailures(providerResult);
        const records = providerResult.documents.map((document) => ({
          sourceUrl: document.sourceUrl,
          finalUrl: document.sourceUrl,
          markdown: document.markdown,
          sourcePath: document.path,
          originalSha256: document.originalSha256,
          convertedSha256: document.convertedSha256,
          gitBlobSha1: document.gitBlobSha1,
          warnings: providerResult!.warnings.filter((warning) => warning.startsWith(`${document.path}:`)),
        }));
        const failureRecords = failedFiles.map((failure) => ({
          url: `https://raw.githubusercontent.com/anomalyco/opencode/${GITHUB_DOCUMENT_COMMIT}/${failure.path}`,
          reason: failure.reason,
        }));
        const successCount = records.length;
        const failureCount = failedFiles.length;
        if (successCount === 0) throw new Error("no fixed GitHub documents were acquired");
        const coverage = {
          status: successCount === GITHUB_DOCUMENT_PATHS.length
            ? "complete_within_declared_scope" as const : "partial" as const,
          limitHit: false,
          duplicateCount: 0,
          rejectedCount: 0,
          providerReportedCount: GITHUB_DOCUMENT_PATHS.length,
          receivedCount: GITHUB_DOCUMENT_PATHS.length,
          successfulCount: successCount,
          failedCount: failureCount,
          omittedCount: 0,
          totalsConsistent: true,
          unresolvedCount: failureCount,
          paginationComplete: true,
          paginationState: "complete" as const,
          explanation: successCount === GITHUB_DOCUMENT_PATHS.length
            ? "All five fixed source documents were acquired at the declared commit; this is not a complete-site snapshot."
            : `${successCount} of five fixed source documents were acquired; remaining fixed files are recorded as failed.`,
        };
        const bundleInput: BundleInput = {
          sourceUrl: GITHUB_DOCUMENT_REPOSITORY_URL,
          scope: GITHUB_DOCUMENT_SOURCE_IDENTITY,
          createdAt,
          provider: GITHUB_DOCUMENT_PROVIDER,
          snapshotIdentity: `phase1e-opencode-github-${GITHUB_DOCUMENT_COMMIT.slice(0, 12)}`,
          pageLimit: GITHUB_DOCUMENT_PAGE_LIMIT,
          records,
          warnings: providerResult.warnings,
          failures: failureRecords,
          coverage,
          sourceMetadata: {
            provider: GITHUB_DOCUMENT_PROVIDER,
            repository_url: GITHUB_DOCUMENT_REPOSITORY_URL,
            commit_sha: GITHUB_DOCUMENT_COMMIT,
            source_paths: [...GITHUB_DOCUMENT_PATHS],
            license: {
              identity: "MIT",
              source_path: GITHUB_LICENSE_PATH,
              source_url: providerResult.license.sourceUrl,
              sha256: providerResult.license.sha256,
              git_blob_sha1: providerResult.license.gitBlobSha1,
            },
            acquired_at: createdAt,
            success_count: successCount,
            failure_count: failureCount,
            failed_files: failedFiles,
            conversion_warnings: providerResult.warnings,
            coverage: successCount === GITHUB_DOCUMENT_PATHS.length ? "complete" : "partial",
          },
          supplementalFiles: new Map([["licenses/opencode-MIT.txt", providerResult.license.sourceBytes]]),
        };
        const bundle = await buildBundle(bundleInput);
        if (!await verifyBundle(bundle.files)) throw new Error("GitHub Bundle checksum verification failed");
        const licenseInBundle = bundle.files.get("licenses/opencode-MIT.txt");
        if (!licenseInBundle || sha256(licenseInBundle) !== providerResult.license.sha256 ||
          !equalBytes(licenseInBundle, providerResult.license.sourceBytes)) {
          throw new Error("unchanged MIT LICENSE verification failed");
        }
        const zip = await createStoredZip(bundle.files);
        const unpacked = readStoredZip(zip);
        if (unpacked.size !== bundle.files.size || !await verifyBundle(unpacked) ||
          [...bundle.files].some(([path, bytes]) => !equalBytes(unpacked.get(path), bytes))) {
          throw new Error("GitHub ZIP round-trip integrity verification failed");
        }
        const zipSha256 = sha256(zip);
        await dependencies.storage.put(GITHUB_DOCUMENT_ARTIFACT_KEY, zip, "application/zip");
        const stored = await dependencies.storage.get(GITHUB_DOCUMENT_ARTIFACT_KEY);
        if (!stored || sha256(stored) !== zipSha256) throw new Error("GitHub stored artifact readback mismatch");
        await dependencies.jobs.markComplete(GITHUB_DOCUMENT_JOB_ID, GITHUB_DOCUMENT_ARTIFACT_KEY, zipSha256);
        return {
          status: successCount > 0 ? "complete" : "failed",
          job_id: GITHUB_DOCUMENT_JOB_ID,
          provider: GITHUB_DOCUMENT_PROVIDER,
          repository: "anomalyco/opencode",
          commit_sha: GITHUB_DOCUMENT_COMMIT,
          acquired_documents: records.map((record) => ({
            path: record.sourcePath,
            source_url: record.sourceUrl,
            original_sha256: record.originalSha256,
            converted_sha256: record.convertedSha256,
            git_blob_sha1: record.gitBlobSha1,
          })),
          document_count: successCount,
          failed_documents: failedFiles,
          coverage: successCount === GITHUB_DOCUMENT_PATHS.length ? "complete" : "partial",
          license: { identity: "MIT", path: GITHUB_LICENSE_PATH, sha256: providerResult.license.sha256 },
          external_https_requests: providerResult.requestCount,
          bundle_sha256: bundle.sha256,
          zip_sha256: zipSha256,
          object_key: GITHUB_DOCUMENT_ARTIFACT_KEY,
          stored_bytes: zip.byteLength,
        };
      } catch {
        if (jobCreated) {
          try {
            await dependencies.jobs.markFailed(GITHUB_DOCUMENT_JOB_ID, "github_acquisition_failed");
          } catch {
            // A failed/ambiguous state remains non-downloadable.
          }
        }
        return failedResult("github_acquisition_failed");
      }
    },

    async getCompletedArtifact(): Promise<Uint8Array | null> {
      try {
        const job = await dependencies.jobs.get(GITHUB_DOCUMENT_JOB_ID);
        if (!isGitHubArtifactJob(job)) return null;
        const bytes = await dependencies.storage.get(GITHUB_DOCUMENT_ARTIFACT_KEY);
        if (!bytes || sha256(bytes) !== job.bundle_sha256?.trim()) return null;
        return bytes;
      } catch {
        return null;
      }
    },
  };
}

function validateSourceResult(result: GitHubDocumentSourceResult): void {
  if (!result || result.provider !== GITHUB_DOCUMENT_PROVIDER ||
    result.repositoryUrl !== GITHUB_DOCUMENT_REPOSITORY_URL ||
    result.commit !== GITHUB_DOCUMENT_COMMIT || result.sourceIdentity !== GITHUB_DOCUMENT_SOURCE_IDENTITY ||
    result.license.path !== GITHUB_LICENSE_PATH || result.license.sourceUrl !==
      `https://raw.githubusercontent.com/anomalyco/opencode/${GITHUB_DOCUMENT_COMMIT}/${GITHUB_LICENSE_PATH}` ||
    sha256(result.license.sourceBytes) !== result.license.sha256 ||
    gitBlobSha1(result.license.sourceBytes) !== result.license.gitBlobSha1 ||
    result.license.content !== new TextDecoder("utf-8", { fatal: true }).decode(result.license.sourceBytes) ||
    !result.license.content.startsWith("MIT License") ||
    !/Copyright\s*\(c\)\s*2025\s+opencode/i.test(result.license.content) ||
    !/Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(result.license.content) ||
    !/THE SOFTWARE IS PROVIDED ["']AS IS["']/i.test(result.license.content) ||
    !/WITHOUT WARRANTY OF ANY KIND/i.test(result.license.content) ||
    result.documents.length > GITHUB_DOCUMENT_PATHS.length ||
    !Number.isSafeInteger(result.requestCount) || result.requestCount < 1 || result.requestCount > 7) {
    throw new Error("GitHub provider result differs from its fixed identity");
  }
  const paths = new Set<string>();
  for (const document of result.documents) {
    const index = GITHUB_DOCUMENT_PATHS.indexOf(document.path as typeof GITHUB_DOCUMENT_PATHS[number]);
    const expectedUrl = `https://raw.githubusercontent.com/anomalyco/opencode/${GITHUB_DOCUMENT_COMMIT}/${document.path}`;
    if (index < 0 || paths.has(document.path) || document.sourceUrl !== expectedUrl ||
      sha256(document.sourceBytes) !== document.originalSha256 ||
      gitBlobSha1(document.sourceBytes) !== document.gitBlobSha1 ||
      sha256(new TextEncoder().encode(document.markdown)) !== document.convertedSha256 ||
      !/^[a-f0-9]{40}$/.test(document.gitBlobSha1)) {
      throw new Error("GitHub document result contains an unexpected path or invalid digest");
    }
    paths.add(document.path);
  }
  if (result.failures.some((failure) => !GITHUB_DOCUMENT_PATHS.includes(failure.path as typeof GITHUB_DOCUMENT_PATHS[number]))) {
    throw new Error("GitHub provider reported a failure outside the fixed file list");
  }
}

function normalizeFailures(result: GitHubDocumentSourceResult): Array<{ path: string; reason: string }> {
  const failures = new Map(result.failures.map((failure) => [failure.path, failure.reason]));
  for (const path of GITHUB_DOCUMENT_PATHS) {
    if (!result.documents.some((document) => document.path === path) && !failures.has(path)) {
      failures.set(path, "not_acquired");
    }
  }
  return [...failures.entries()].map(([path, reason]) => ({ path, reason }));
}

function isGitHubArtifactJob(job: StoredPhase1Job | null): job is StoredPhase1Job {
  return !!job && job.job_id === GITHUB_DOCUMENT_JOB_ID &&
    job.source_url === GITHUB_DOCUMENT_SOURCE_IDENTITY && job.status === "complete" &&
    job.object_key === GITHUB_DOCUMENT_ARTIFACT_KEY && typeof job.bundle_sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(job.bundle_sha256);
}

function failedResult(errorCode: string): Record<string, unknown> {
  return {
    status: "failed",
    job_id: GITHUB_DOCUMENT_JOB_ID,
    provider: GITHUB_DOCUMENT_PROVIDER,
    document_count: 0,
    failed_documents: [],
    coverage: "unknown",
    error_code: errorCode,
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256String(value: string): string {
  return sha256(Buffer.from(value, "utf8"));
}

function gitBlobSha1(bytes: Uint8Array): string {
  return createHash("sha1").update(Buffer.from(`blob ${bytes.byteLength}\0`, "utf8")).update(bytes).digest("hex");
}

function equalBytes(left: Uint8Array | undefined, right: Uint8Array): boolean {
  return !!left && left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function randomId(): string {
  return randomUUID();
}
