import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  createLiveAcquisition,
  LIVE_OPENCODE_ROOT,
  LIVE_OPENCODE_PAGE_LIMIT,
  LIVE_OPENCODE_DEPTH,
  LIVE_OPENCODE_ARTIFACT_KEY,
  LIVE_OPENCODE_JOB_ID,
} from "../src/phase1/live-acquisition.ts";
import type { ConsumeOnceAuthorization } from "../src/phase1/preflight.ts";
import type { CrawlJob, CrawlPage, CrawlProvider, CrawlRequest } from "../src/phase1/crawl.ts";
import type { StoredPhase1Job } from "../src/phase1/postgres-adapters.ts";
import { readStoredZip } from "../src/phase1/zip.ts";
import { verifyBundle } from "../src/phase1/bundle.ts";

function fakeJobRepository() {
  let stored: StoredPhase1Job | null = null;
  return {
    calls: [] as string[],
    async create(input: { jobId: string; sourceUrl: string }) {
      this.calls.push("create");
      assert.equal(input.jobId, LIVE_OPENCODE_JOB_ID);
      assert.equal(input.sourceUrl, LIVE_OPENCODE_ROOT);
      stored = {
        job_id: input.jobId,
        status: "queued",
        source_url: input.sourceUrl,
        created_at: "2026-11-29T00:00:00.000Z",
        updated_at: "2026-11-29T00:00:00.000Z",
      };
    },
    async markRunning(jobId: string) {
      this.calls.push("running");
      assert.equal(jobId, LIVE_OPENCODE_JOB_ID);
      if (!stored) throw new Error("missing job");
      stored = { ...stored, status: "running" };
    },
    async markComplete(jobId: string, objectKey: string, sha256: string) {
      this.calls.push("complete");
      assert.equal(jobId, LIVE_OPENCODE_JOB_ID);
      stored = { ...stored!, status: "complete", object_key: objectKey, bundle_sha256: sha256 };
    },
    async markFailed(jobId: string, errorCode: string) {
      this.calls.push("failed");
      assert.equal(jobId, LIVE_OPENCODE_JOB_ID);
      stored = { ...stored!, status: "failed", error_code: errorCode };
    },
    async get(jobId: string) {
      assert.equal(jobId, LIVE_OPENCODE_JOB_ID);
      return stored;
    },
  };
}

function fakeProvider(records: CrawlPage["records"], onSubmit: (request: CrawlRequest) => Promise<void>) {
  let submitted = false;
  const provider: CrawlProvider = {
    name: "guarded-http",
    async submit(request) {
      await onSubmit(request);
      submitted = true;
      return "provider-job";
    },
    async poll(jobId): Promise<CrawlJob> {
      assert.equal(jobId, "provider-job");
      assert.equal(submitted, true);
      return { status: "completed", total: records.length, finished: records.length };
    },
    async page(jobId): Promise<CrawlPage> {
      assert.equal(jobId, "provider-job");
      return { records, total: records.length, finished: records.length };
    },
  };
  return provider;
}

function documentRecords(count: number): CrawlPage["records"] {
  return Array.from({ length: count }, (_, index) => ({
    url: index === 0 ? LIVE_OPENCODE_ROOT : `${LIVE_OPENCODE_ROOT}page-${index}/`,
    status: "completed",
    outcome: "success",
    markdown: `# Official documentation page ${index}\n`,
    metadata: { url: index === 0 ? LIVE_OPENCODE_ROOT : `${LIVE_OPENCODE_ROOT}page-${index}/`, status: 200 },
  }));
}

test("live acquisition fixes scope and reports page-limit coverage as partial", async () => {
  const jobs = fakeJobRepository();
  let zip: Uint8Array | null = null;
  let authorizationCalls = 0;
  let requestCount = 0;
  let jobRowReservations = 0;
  let seenRequest: CrawlRequest | undefined;
  const authorization = (token: string): ConsumeOnceAuthorization => ({
    async consumeOnce(scope) {
      authorizationCalls += 1;
      assert.equal(token, "one-time-approval");
      assert.deepEqual(scope, {
        sourceUrl: LIVE_OPENCODE_ROOT,
        pageLimit: LIVE_OPENCODE_PAGE_LIMIT,
        depth: LIVE_OPENCODE_DEPTH,
      });
    },
  });
  const acquisition = createLiveAcquisition({
    jobs,
    authorize: authorization,
    createProvider: (consumeOnce, reserveHttpsRequest) => {
      assert.equal(typeof reserveHttpsRequest, "function");
      return fakeProvider(documentRecords(6), async (request) => {
        seenRequest = request;
        await consumeOnce.consumeOnce({
          sourceUrl: request.url,
          pageLimit: request.limit,
          depth: request.depth,
        });
        await reserveHttpsRequest();
        requestCount += 1;
      });
    },
    reserveHttpsRequest: async () => {},
    reserveJobRow: async () => { jobRowReservations += 1; },
    storage: {
      async put(key, bytes) {
        assert.equal(key, LIVE_OPENCODE_ARTIFACT_KEY);
        zip = new Uint8Array(bytes);
      },
      async get(key) {
        assert.equal(key, LIVE_OPENCODE_ARTIFACT_KEY);
        return zip && new Uint8Array(zip);
      },
    },
    now: () => new Date("2026-11-29T12:00:00.000Z"),
  });
  const result = await acquisition.acquire("one-time-approval");
  assert.equal(result.status, "complete");
  assert.equal(result.job_id, LIVE_OPENCODE_JOB_ID);
  assert.equal(result.acquired_pages, 5);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.limit_hit, true);
  assert.equal(result.external_https_requests, 1);
  assert.equal(authorizationCalls, 1);
  assert.equal(jobRowReservations, 1);
  assert.deepEqual({
    url: seenRequest?.url,
    limit: seenRequest?.limit,
    depth: seenRequest?.depth,
    render: seenRequest?.render,
    external: seenRequest?.options.includeExternalLinks,
    subdomains: seenRequest?.options.includeSubdomains,
  }, {
    url: LIVE_OPENCODE_ROOT,
    limit: 5,
    depth: 2,
    render: false,
    external: false,
    subdomains: false,
  });
  assert.equal(requestCount, 1);
  assert.deepEqual(jobs.calls, ["create", "running", "complete"]);
  assert.ok(zip);
  const files = readStoredZip(zip!);
  assert.equal(await verifyBundle(files), true);
  const manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json")));
  assert.equal(manifest.source_url, LIVE_OPENCODE_ROOT);
  assert.equal(manifest.provider.name, "guarded-http");
  assert.equal(manifest.coverage.status, "partial");
  assert.equal(manifest.documents.length, 5);
  assert.equal(files.has("combined.md"), true);
  assert.equal(files.has("changes.json"), true);
  assert.equal(files.has("README.md"), true);
  assert.equal(files.has("SHA256SUMS"), true);
  const artifact = await acquisition.getCompletedArtifact();
  assert.equal(createHash("sha256").update(artifact!).digest("hex"), result.zip_sha256);
  assert.equal("markdown" in result, false);
  const replay = await acquisition.acquire("one-time-approval");
  assert.equal(replay.status, "failed");
  assert.equal(replay.error_code, "job_already_attempted");
  assert.deepEqual(jobs.calls, ["create", "running", "complete"]);
});

test("live acquisition consumes authorization before provider network activity", async () => {
  const jobs = fakeJobRepository();
  let networkCalls = 0;
  const acquisition = createLiveAcquisition({
    jobs,
    authorize: () => ({
      async consumeOnce() {
        throw new Error("authorization already consumed");
      },
    }),
    createProvider: (consumeOnce) => fakeProvider(documentRecords(1), async (request) => {
      await consumeOnce.consumeOnce({
        sourceUrl: request.url,
        pageLimit: request.limit,
        depth: request.depth,
      });
      networkCalls += 1;
    }),
    reserveHttpsRequest: async () => {},
    reserveJobRow: async () => {},
    storage: { put: async () => {}, get: async () => null },
    now: () => new Date("2026-11-29T12:00:00.000Z"),
  });
  const result = await acquisition.acquire("spent-approval-token");
  assert.equal(result.status, "failed");
  assert.equal(networkCalls, 0);
  assert.equal(jobs.calls.includes("failed"), true);
  assert.equal(await acquisition.getCompletedArtifact(), null);
});

test("live acquisition refuses a ninth HTTPS request before reserving it", async () => {
  const jobs = fakeJobRepository();
  let persistentReservations = 0;
  let providerAttempts = 0;
  const acquisition = createLiveAcquisition({
    jobs,
    authorize: () => ({ consumeOnce: async () => {} }),
    createProvider: (_authorization, reserveHttpsRequest) => fakeProvider(
      documentRecords(1),
      async () => {
        for (let index = 0; index < 9; index += 1) {
          providerAttempts += 1;
          await reserveHttpsRequest();
        }
      },
    ),
    reserveHttpsRequest: async () => { persistentReservations += 1; },
    reserveJobRow: async () => {},
    storage: { put: async () => {}, get: async () => null },
    now: () => new Date("2026-11-29T12:00:00.000Z"),
  });
  const result = await acquisition.acquire("bounded-approval-token");
  assert.equal(result.status, "failed");
  assert.equal(providerAttempts, 9);
  assert.equal(persistentReservations, 8);
  assert.equal(result.external_https_requests, 8);
  assert.equal(jobs.calls.includes("complete"), false);
});
