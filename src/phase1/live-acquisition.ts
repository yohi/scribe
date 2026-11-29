import { createHash } from "node:crypto";
import type { ObjectIO } from "./reserved-storage.ts";
import { RESERVED_OBJECT_PREFIX } from "./reserved-storage.ts";
import { acquirePages, type CrawlPage, type CrawlProvider } from "./crawl.ts";
import { buildBundle, verifyBundle } from "./bundle.ts";
import {
  PostgresJobRepository,
  type NewPhase1Job,
  type StoredPhase1Job,
} from "./postgres-adapters.ts";
import type { ConsumeOnceAuthorization } from "./preflight.ts";
import { createStoredZip, readStoredZip } from "./zip.ts";

export const LIVE_OPENCODE_ROOT = "https://opencode.ai/docs/";
export const LIVE_OPENCODE_PAGE_LIMIT = 5;
export const LIVE_OPENCODE_DEPTH = 2;
export const LIVE_OPENCODE_MAX_HTTPS_REQUESTS = 8;
export const LIVE_OPENCODE_ROBOTS_URL = "https://opencode.ai/robots.txt";
export const LIVE_OPENCODE_JOB_ID = "phase1e-opencode-docs";
export const LIVE_OPENCODE_ARTIFACT_KEY = `${RESERVED_OBJECT_PREFIX}opencode-docs-phase1e.zip`;

type LiveJobs = Pick<
  PostgresJobRepository,
  "create" | "markRunning" | "markComplete" | "markFailed" | "get"
>;

export interface LiveAcquisitionResult {
  status: "complete" | "failed";
  job_id: string;
  acquired_pages: number;
  failed_pages: number;
  pages: Array<{
    url: string;
    final_url: string;
    http_status: number | null;
    result: "success" | "failed";
    markdown_bytes: number;
  }>;
  coverage?: {
    status: "complete_within_declared_scope" | "partial";
    limit_hit: boolean;
    failed_count: number;
    omitted_count: number;
    received_count: number;
    successful_count: number;
    explanation: string;
  };
  external_https_requests: number;
  object_key?: string;
  bundle_sha256?: string;
  zip_sha256?: string;
  error_code?: string;
}

export interface LiveAcquisitionOptions {
  jobs: LiveJobs;
  authorize: (token: string) => ConsumeOnceAuthorization;
  createProvider: (
    authorization: ConsumeOnceAuthorization,
    reserveHttpsRequest: () => Promise<void>,
  ) => CrawlProvider;
  reserveHttpsRequest: () => Promise<unknown>;
  reserveJobRow: () => Promise<unknown>;
  storage: ObjectIO;
  now?: () => Date;
}

export function createLiveAcquisition(options: LiveAcquisitionOptions) {
  let attempted = false;
  const now = options.now ?? (() => new Date());

  return {
    async acquire(approvalToken: string): Promise<LiveAcquisitionResult> {
      if (attempted) return failed("job_already_attempted");
      attempted = true;
      if (typeof approvalToken !== "string" || approvalToken.length < 16 || approvalToken.length > 512) {
        return failed("authorization_invalid");
      }

      let jobCreated = false;
      let externalHttpsRequests = 0;
      try {
        const authorization = options.authorize(approvalToken);
        await options.reserveJobRow();
        const job: NewPhase1Job = {
          jobId: LIVE_OPENCODE_JOB_ID,
          sourceUrl: LIVE_OPENCODE_ROOT,
        };
        await options.jobs.create(job);
        jobCreated = true;
        await options.jobs.markRunning(LIVE_OPENCODE_JOB_ID);

        const provider = options.createProvider(authorization, async () => {
          if (externalHttpsRequests >= LIVE_OPENCODE_MAX_HTTPS_REQUESTS) {
            throw new Error("Phase 1-E HTTPS request ceiling reached");
          }
          await options.reserveHttpsRequest();
          externalHttpsRequests += 1;
        });
        const observedRecords: CrawlPage["records"] = [];
        const capturingProvider: CrawlProvider = {
          name: provider.name,
          submit: (request) => provider.submit(request),
          poll: (jobId) => provider.poll(jobId),
          page: async (jobId, cursor) => {
            const page = await provider.page(jobId, cursor);
            observedRecords.push(...page.records);
            return page;
          },
        };
        const collected = await acquirePages(
          capturingProvider,
          LIVE_OPENCODE_ROOT,
          LIVE_OPENCODE_PAGE_LIMIT,
          { maxPolls: 1, pageLimit: LIVE_OPENCODE_PAGE_LIMIT },
        );
        const pageMetadata = observedRecords.map((record) => ({
          url: record.url,
          final_url: record.metadata?.url ?? record.url,
          http_status: record.metadata?.status ?? null,
          result: record.status === "completed" &&
            (record.outcome === undefined || record.outcome === "success") &&
            typeof record.markdown === "string" ? "success" as const : "failed" as const,
          markdown_bytes: typeof record.markdown === "string"
            ? Buffer.byteLength(record.markdown, "utf8")
            : 0,
        }));
        if (collected.pages.length === 0) {
          await options.jobs.markFailed(LIVE_OPENCODE_JOB_ID, "no_pages_acquired");
          return resultFromCollection("failed", collected, pageMetadata, externalHttpsRequests, {
            error_code: "no_pages_acquired",
          });
        }

        const createdAt = now().toISOString();
        const bundle = await buildBundle({
          sourceUrl: LIVE_OPENCODE_ROOT,
          scope: `${LIVE_OPENCODE_ROOT}**`,
          createdAt,
          provider: provider.name ?? "guarded-http",
          snapshotIdentity: `${LIVE_OPENCODE_JOB_ID}-limited-v1`,
          pageLimit: LIVE_OPENCODE_PAGE_LIMIT,
          records: collected.pages,
          warnings: ["Limited Phase 1-E evidence; not a complete-site snapshot."],
          failures: collected.failures,
          coverage: collected.coverage,
        });
        if (!await verifyBundle(bundle.files)) throw new Error("bundle integrity verification failed");
        const zip = await createStoredZip(bundle.files);
        const unpacked = readStoredZip(zip);
        if (unpacked.size !== bundle.files.size ||
          [...bundle.files].some(([path, bytes]) => !equalBytes(unpacked.get(path), bytes))) {
          throw new Error("ZIP integrity verification failed");
        }
        const zipSha256 = sha256(zip);
        await options.storage.put(LIVE_OPENCODE_ARTIFACT_KEY, zip, "application/zip");
        const stored = await options.storage.get(LIVE_OPENCODE_ARTIFACT_KEY);
        if (!stored || sha256(stored) !== zipSha256) {
          throw new Error("stored artifact integrity verification failed");
        }
        await options.jobs.markComplete(LIVE_OPENCODE_JOB_ID, LIVE_OPENCODE_ARTIFACT_KEY, zipSha256);
        return resultFromCollection("complete", collected, pageMetadata, externalHttpsRequests, {
          object_key: LIVE_OPENCODE_ARTIFACT_KEY,
          bundle_sha256: bundle.sha256,
          zip_sha256: zipSha256,
        });
      } catch {
        if (jobCreated) {
          try {
            await options.jobs.markFailed(LIVE_OPENCODE_JOB_ID, "acquisition_failed");
          } catch {
            // A failed/ambiguous transition remains non-downloadable.
          }
        }
        return failed("acquisition_failed", externalHttpsRequests);
      }
    },

    async getCompletedArtifact(): Promise<Uint8Array | null> {
      try {
        const job = await options.jobs.get(LIVE_OPENCODE_JOB_ID);
        if (!isCompletedArtifactJob(job)) return null;
        const bytes = await options.storage.get(LIVE_OPENCODE_ARTIFACT_KEY);
        if (!bytes || sha256(bytes) !== job.bundle_sha256?.trim()) return null;
        return bytes;
      } catch {
        return null;
      }
    },
  };
}

function resultFromCollection(
  status: LiveAcquisitionResult["status"],
  collected: Awaited<ReturnType<typeof acquirePages>>,
  pages: LiveAcquisitionResult["pages"],
  externalHttpsRequests: number,
  extra: Pick<LiveAcquisitionResult, "object_key" | "bundle_sha256" | "zip_sha256" | "error_code"> = {},
): LiveAcquisitionResult {
  return {
    status,
    job_id: LIVE_OPENCODE_JOB_ID,
    acquired_pages: collected.pages.length,
    failed_pages: collected.failures.length,
    pages,
    coverage: {
      status: collected.coverage.status,
      limit_hit: collected.coverage.limitHit,
      failed_count: collected.coverage.failedCount,
      omitted_count: collected.coverage.omittedCount,
      received_count: collected.coverage.receivedCount,
      successful_count: collected.coverage.successfulCount,
      explanation: collected.coverage.explanation,
    },
    external_https_requests: externalHttpsRequests,
    ...extra,
  };
}

function failed(errorCode: string, externalHttpsRequests = 0): LiveAcquisitionResult {
  return {
    status: "failed",
    job_id: LIVE_OPENCODE_JOB_ID,
    acquired_pages: 0,
    failed_pages: 0,
    pages: [],
    external_https_requests: externalHttpsRequests,
    error_code: errorCode,
  };
}

function isCompletedArtifactJob(job: StoredPhase1Job | null): job is StoredPhase1Job {
  return job?.status === "complete" &&
    job.source_url === LIVE_OPENCODE_ROOT &&
    job.object_key === LIVE_OPENCODE_ARTIFACT_KEY &&
    typeof job.bundle_sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(job.bundle_sha256.trim());
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function equalBytes(left: Uint8Array | undefined, right: Uint8Array): boolean {
  if (!left || left.byteLength !== right.byteLength) return false;
  return left.every((byte, index) => byte === right[index]);
}
