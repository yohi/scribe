import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createGitHubDocumentAcquisition,
  GITHUB_DOCUMENT_ARTIFACT_KEY,
  GITHUB_DOCUMENT_JOB_ID,
  GitHubDocumentJobRepository,
  PostgresGitHubDocumentAuthorization,
  issueGitHubDocumentApproval,
  type GitHubDocumentJobs,
} from "../src/phase1/github-live-acquisition.ts";
import {
  GITHUB_DOCUMENT_COMMIT,
  GITHUB_DOCUMENT_PATHS,
  GITHUB_DOCUMENT_SOURCE_IDENTITY,
  GITHUB_DOCUMENT_REPOSITORY_URL,
  GITHUB_LICENSE_PATH,
  type GitHubDocumentSourceResult,
} from "../src/phase1/github-document-provider.ts";
import { issuePostgresCrawlApproval, type SqlExecutor } from "../src/phase1/postgres-adapters.ts";
import { readStoredZip } from "../src/phase1/zip.ts";

class MemorySql implements SqlExecutor {
  readonly approvals = new Map<string, Record<string, unknown>>();
  readonly jobs = new Map<string, Record<string, unknown>>();

  async query(sql: string, values: readonly unknown[] = []) {
    if (sql.includes("UPDATE scribe_phase1_probe_budget")) {
      return { rows: [{ used_count: 1 }] };
    }
    if (sql.includes("INSERT INTO scribe_phase1_approvals")) {
      this.approvals.set(String(values[1]), {
        approval_id: values[0],
        token_sha256: values[1],
        approved_source_url: values[2],
        page_limit: values[3],
        depth: values[4],
        consumed_at: null,
        revoked_at: null,
        expires_at: values[5],
      });
      return { rows: [] };
    }
    if (sql.includes("UPDATE scribe_phase1_approvals")) {
      const [digest, identity, pageLimit, depth] = values;
      const row = this.approvals.get(String(digest));
      if (!row || row.approved_source_url !== identity || Number(row.page_limit) < Number(pageLimit) ||
        Number(row.depth) < Number(depth) || row.consumed_at !== null || row.revoked_at !== null ||
        new Date(String(row.expires_at)).getTime() <= Date.now()) return { rows: [] };
      row.consumed_at = new Date().toISOString();
      return { rows: [{ approval_id: row.approval_id }] };
    }
    if (sql.includes("INSERT INTO scribe_phase1_jobs")) {
      const [jobId, sourceUrl] = values;
      if (this.jobs.has(String(jobId))) throw new Error("duplicate job");
      this.jobs.set(String(jobId), {
        job_id: jobId,
        source_url: sourceUrl,
        status: "queued",
        object_key: null,
        bundle_sha256: null,
      });
      return { rows: [] };
    }
    if (sql.includes("UPDATE scribe_phase1_jobs")) {
      const row = this.jobs.get(String(values[0]));
      if (!row) return { rows: [] };
      if (sql.includes("SET status = $3")) {
        row.status = values[2];
      } else if (sql.includes("SET status = 'complete'")) {
        row.status = "complete";
        row.object_key = values[1];
        row.bundle_sha256 = values[2];
      } else if (sql.includes("SET status = 'failed'")) {
        row.status = "failed";
      }
      return { rows: [{ job_id: row.job_id }] };
    }
    if (sql.includes("FROM scribe_phase1_jobs WHERE job_id")) {
      const row = this.jobs.get(String(values[0]));
      return { rows: row ? [{ ...row }] : [] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

function makeSource(): GitHubDocumentSourceResult {
  const licenseBytes = readFileSync(new URL("./fixtures/opencode-LICENSE", import.meta.url));
  const gitBlobSha1 = (bytes: Uint8Array) =>
    createHash("sha1").update(Buffer.from(`blob ${bytes.byteLength}\0`)).update(bytes).digest("hex");
  const licenseUrl = `https://raw.githubusercontent.com/anomalyco/opencode/${GITHUB_DOCUMENT_COMMIT}/${GITHUB_LICENSE_PATH}`;
  const documents = GITHUB_DOCUMENT_PATHS.map((path) => {
    const sourceBytes = new TextEncoder().encode(`# ${path}\n\nSafe Markdown content.\n`);
    const markdown = new TextDecoder().decode(sourceBytes);
    return {
      path,
      sourceUrl: `https://raw.githubusercontent.com/anomalyco/opencode/${GITHUB_DOCUMENT_COMMIT}/${path}`,
      sourceBytes,
      originalSha256: createHash("sha256").update(sourceBytes).digest("hex"),
      gitBlobSha1: gitBlobSha1(sourceBytes),
      markdown,
      convertedSha256: createHash("sha256").update(markdown).digest("hex"),
    };
  });
  return {
    provider: "github-document",
    repository: "anomalyco/opencode",
    repositoryUrl: GITHUB_DOCUMENT_REPOSITORY_URL,
    commit: GITHUB_DOCUMENT_COMMIT,
    sourceIdentity: GITHUB_DOCUMENT_SOURCE_IDENTITY,
    license: {
      path: GITHUB_LICENSE_PATH,
      sourceUrl: licenseUrl,
      content: new TextDecoder().decode(licenseBytes),
      sourceBytes: licenseBytes,
      sha256: createHash("sha256").update(licenseBytes).digest("hex"),
      gitBlobSha1: gitBlobSha1(licenseBytes),
    },
    documents,
    failures: [],
    warnings: [],
    requestCount: 6,
    coverage: "complete",
  };
}

test("GitHub approval binds the fixed provider/repository/commit/file set and is consumed once", async () => {
  const db = new MemorySql();
  const issued = await issueGitHubDocumentApproval(db, {
    expiresAt: new Date(Date.now() + 5 * 60_000),
    approvedBy: "phase1-owner",
  });
  const row = [...db.approvals.values()][0]!;
  assert.equal(row.approved_source_url, GITHUB_DOCUMENT_SOURCE_IDENTITY);
  assert.equal(row.page_limit, 5);
  assert.equal(row.depth, 1);
  assert.equal(row.token_sha256, createHash("sha256").update(issued.token).digest("hex"));

  const authorization = new PostgresGitHubDocumentAuthorization(db, issued.token);
  await authorization.consumeOnce({
    sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY,
    pageLimit: 5,
    depth: 1,
  });
  await assert.rejects(authorization.consumeOnce({
    sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY,
    pageLimit: 5,
    depth: 1,
  }), /consum|authoriz/i);
});

test("an OpenCode Web approval cannot be consumed by the GitHub document provider", async () => {
  const db = new MemorySql();
  const webApproval = await issuePostgresCrawlApproval(db, {
    sourceUrl: "https://opencode.ai/docs/",
    pageLimit: 5,
    depth: 2,
    expiresAt: new Date(Date.now() + 5 * 60_000),
    approvedBy: "phase1-owner",
  });
  const authorization = new PostgresGitHubDocumentAuthorization(db, webApproval.token);
  await assert.rejects(authorization.consumeOnce({
    sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY,
    pageLimit: 5,
    depth: 1,
  }), /mismatch|approval/i);
});

test("invalid GitHub approval is consumed/rejected before reserving or creating the fixed Job", async () => {
  const events: string[] = [];
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() { events.push("job-create"); },
      async markRunning() { events.push("job-running"); },
      async markComplete() {},
      async markFailed() {},
      async get() { return null; },
    },
    authorize: () => ({
      async consumeOnce() {
        events.push("approval-consume");
        throw new Error("approval missing");
      },
    }),
    createProvider: () => ({
      async acquire() {
        events.push("network-provider");
        return makeSource();
      },
    }),
    reserveJobRow: async () => { events.push("job-budget"); },
    storage: { async put() {}, async get() { return null; } },
  });
  const result = await acquisition.acquire("not-a-valid-approved-token");
  assert.equal(result.status, "failed");
  assert.deepEqual(events, ["approval-consume"]);
});

test("coordinator rejects a forged non-MIT license before any artifact write", async () => {
  const source = makeSource();
  const badLicense = new TextEncoder().encode("MIT License\nCopyright (c) 2025 opencode\nNo grant text.\n");
  source.license.content = new TextDecoder().decode(badLicense);
  source.license.sourceBytes = badLicense;
  source.license.sha256 = createHash("sha256").update(badLicense).digest("hex");
  let putCalled = false;
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() {},
      async markRunning() {},
      async markComplete() {},
      async markFailed() {},
      async get() { return null; },
    },
    authorize: () => ({ async consumeOnce() {} }),
    createProvider: () => ({ async acquire() { return source; } }),
    reserveJobRow: async () => {},
    storage: {
      async put() { putCalled = true; },
      async get() { return null; },
    },
  });
  const result = await acquisition.acquire("one-time-github-token");
  assert.equal(result.status, "failed");
  assert.equal(putCalled, false);
});

test("coordinator rejects an altered but otherwise valid MIT license before any artifact write", async () => {
  const source = makeSource();
  const alteredLicense = new TextEncoder().encode(
    source.license.content.replace("Copyright (c) 2025 opencode", "Copyright (c) 2025 opencode altered"),
  );
  source.license.content = new TextDecoder().decode(alteredLicense);
  source.license.sourceBytes = alteredLicense;
  source.license.sha256 = createHash("sha256").update(alteredLicense).digest("hex");
  source.license.gitBlobSha1 = createHash("sha1")
    .update(Buffer.from(`blob ${alteredLicense.byteLength}\0`))
    .update(alteredLicense)
    .digest("hex");
  let putCalled = false;
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() {},
      async markRunning() {},
      async markComplete() {},
      async markFailed() {},
      async get() { return null; },
    },
    authorize: () => ({ async consumeOnce() {} }),
    createProvider: () => ({ async acquire() { return source; } }),
    reserveJobRow: async () => {},
    storage: {
      async put() { putCalled = true; },
      async get() { return null; },
    },
  });
  const result = await acquisition.acquire("one-time-github-token");
  assert.equal(result.status, "failed");
  assert.equal(putCalled, false);
});

test("coordinator does not publish an artifact when none of the fixed documents were acquired", async () => {
  const source = makeSource();
  source.documents = [];
  source.failures = GITHUB_DOCUMENT_PATHS.map((path) => ({ path, reason: "not_found" }));
  source.coverage = "partial";
  let putCalled = false;
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() {},
      async markRunning() {},
      async markComplete() { throw new Error("must not mark an empty acquisition complete"); },
      async markFailed() {},
      async get() { return null; },
    },
    authorize: () => ({ async consumeOnce() {} }),
    createProvider: () => ({ async acquire() { return source; } }),
    reserveJobRow: async () => {},
    storage: {
      async put() { putCalled = true; },
      async get() { return null; },
    },
  });
  const result = await acquisition.acquire("one-time-github-token");
  assert.equal(result.status, "failed");
  assert.equal(putCalled, false);
});

test("coordinator rejects a blank document before publishing or completing its Job", async () => {
  const source = makeSource();
  source.documents[0]!.markdown = " \n\t\r\n ";
  source.documents[0]!.convertedSha256 = createHash("sha256")
    .update(source.documents[0]!.markdown)
    .digest("hex");
  let putCalled = false;
  let completeCalled = false;
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() {},
      async markRunning() {},
      async markComplete() { completeCalled = true; },
      async markFailed() {},
      async get() { return null; },
    },
    authorize: () => ({ async consumeOnce() {} }),
    createProvider: () => ({ async acquire() { return source; } }),
    reserveJobRow: async () => {},
    storage: {
      async put() { putCalled = true; },
      async get() { return null; },
    },
  });
  const result = await acquisition.acquire("one-time-github-token");
  assert.equal(result.status, "failed");
  assert.equal(putCalled, false);
  assert.equal(completeCalled, false);
});

test("coordinator verifies the Git blob identity separately from source SHA-256", async () => {
  const source = makeSource();
  source.documents[0]!.gitBlobSha1 = "d".repeat(40);
  let putCalled = false;
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() {},
      async markRunning() {},
      async markComplete() {},
      async markFailed() {},
      async get() { return null; },
    },
    authorize: () => ({ async consumeOnce() {} }),
    createProvider: () => ({ async acquire() { return source; } }),
    reserveJobRow: async () => {},
    storage: {
      async put() { putCalled = true; },
      async get() { return null; },
    },
  });
  const result = await acquisition.acquire("one-time-github-token");
  assert.equal(result.status, "failed");
  assert.equal(putCalled, false);
});

test("GitHub Job repository accepts only its fixed Job and complete source identity", async () => {
  const db = new MemorySql();
  const jobs = new GitHubDocumentJobRepository(db);
  await assert.rejects(jobs.create({
    jobId: GITHUB_DOCUMENT_JOB_ID,
    sourceUrl: "https://opencode.ai/docs/",
  }), /identity|source|fixed/i);
  assert.equal(db.jobs.size, 0);
  await jobs.create({ jobId: GITHUB_DOCUMENT_JOB_ID, sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY });
  assert.equal((await jobs.get(GITHUB_DOCUMENT_JOB_ID))?.source_url, GITHUB_DOCUMENT_SOURCE_IDENTITY);
});

test("GitHub coordinator stores a LICENSE-inclusive verified ZIP and gates download on matching completion", async () => {
  const events: string[] = [];
  const source = makeSource();
  const stored = new Map<string, Uint8Array>();
  const jobs: GitHubDocumentJobs = {
    async create(input) {
      events.push("job-create");
      assert.equal(input.jobId, GITHUB_DOCUMENT_JOB_ID);
      assert.equal(input.sourceUrl, GITHUB_DOCUMENT_SOURCE_IDENTITY);
    },
    async markRunning() { events.push("job-running"); },
    async markComplete(jobId, objectKey, digest) {
      events.push("job-complete");
      assert.equal(jobId, GITHUB_DOCUMENT_JOB_ID);
      assert.equal(objectKey, GITHUB_DOCUMENT_ARTIFACT_KEY);
      assert.equal(digest, createHash("sha256").update(stored.get(objectKey)!).digest("hex"));
    },
    async markFailed() { events.push("job-failed"); },
    async get(jobId) {
      if (!events.includes("job-complete") || jobId !== GITHUB_DOCUMENT_JOB_ID) return null;
      return {
        job_id: GITHUB_DOCUMENT_JOB_ID,
        source_url: GITHUB_DOCUMENT_SOURCE_IDENTITY,
        status: "complete",
        object_key: GITHUB_DOCUMENT_ARTIFACT_KEY,
        bundle_sha256: createHash("sha256").update(stored.get(GITHUB_DOCUMENT_ARTIFACT_KEY)!).digest("hex"),
      };
    },
  };
  const acquisition = createGitHubDocumentAcquisition({
    jobs,
    authorize: () => ({
      async consumeOnce(scope) {
        events.push("authorization-consumed");
        assert.deepEqual(scope, {
          sourceUrl: GITHUB_DOCUMENT_SOURCE_IDENTITY,
          pageLimit: 5,
          depth: 1,
        });
      },
    }),
    createProvider: () => ({
      async acquire() {
        events.push("provider");
        return source;
      },
    }),
    reserveJobRow: async () => { events.push("reserve-job-row"); },
    storage: {
      async put(key, bytes) {
        assert.equal(key, GITHUB_DOCUMENT_ARTIFACT_KEY);
        assert.equal(stored.has(key), false);
        stored.set(key, new Uint8Array(bytes));
      },
      async get(key) {
        return stored.get(key) ?? null;
      },
    },
    now: () => new Date("2026-11-29T00:00:00.000Z"),
  });

  assert.equal(await acquisition.getCompletedArtifact(), null);
  const result = await acquisition.acquire("one-time-github-token");
  assert.equal(result.status, "complete");
  assert.equal(result.document_count, 5);
  assert.deepEqual(events.slice(0, 5), [
    "authorization-consumed",
    "reserve-job-row",
    "job-create",
    "job-running",
    "provider",
  ]);
  const zipBytes = await acquisition.getCompletedArtifact();
  assert.ok(zipBytes);
  const files = readStoredZip(zipBytes!);
  assert.equal(new TextDecoder().decode(files.get("licenses/opencode-MIT.txt")), source.license.content);
  assert.equal(await acquisition.getCompletedArtifact().then((bytes) => bytes?.byteLength), zipBytes?.byteLength);
  const replay = await acquisition.acquire("one-time-github-token");
  assert.equal(replay.status, "failed");
  assert.equal("markdown" in replay, false);
  assert.equal(events.filter((event) => event === "provider").length, 1);
});

test("coordinator does not expose an artifact for mismatched Job identity", async () => {
  const acquisition = createGitHubDocumentAcquisition({
    jobs: {
      async create() {},
      async markRunning() {},
      async markComplete() {},
      async markFailed() {},
      async get() {
        return {
          job_id: GITHUB_DOCUMENT_JOB_ID,
          source_url: "https://opencode.ai/docs/",
          status: "complete",
          object_key: GITHUB_DOCUMENT_ARTIFACT_KEY,
          bundle_sha256: "f".repeat(64),
        };
      },
    },
    authorize: () => ({ async consumeOnce() {} }),
    createProvider: () => ({ async acquire() { return makeSource(); } }),
    reserveJobRow: async () => {},
    storage: {
      async put() {},
      async get() { return new Uint8Array([1, 2, 3]); },
    },
  });
  assert.equal(await acquisition.getCompletedArtifact(), null);
});
