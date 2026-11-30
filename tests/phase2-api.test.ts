import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubDocumentSourceResult } from "../src/phase1/github-document-provider.ts";
import type {
  BudgetRepository,
  JobRepository,
  Phase2Job,
  Phase2Snapshot,
  SnapshotRepository,
  SourceRecord,
  SourceRepository,
} from "../src/phase2/model.ts";
import { createPhase2Handler } from "../src/phase2/api.ts";
import { SnapshotPublicationStateUnknownError } from "../src/phase2/snapshot-service.ts";

const token = "phase2-service-token-that-is-at-least-32-bytes";
const owner = "owner@example.com";
const source: SourceRecord = {
  sourceId: "source-1",
  displayName: "Docs",
  owner: "example",
  repository: "docs",
  ref: "main",
  paths: ["docs/index.md"],
  maxDocuments: 1,
  permissionStatus: "pending",
  rightsStatus: "unknown",
  configRevision: 1,
  compatibilityFingerprint: "a".repeat(64),
  latestSnapshotId: null,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

function makeHarness(options: {
  coverage?: "complete" | "partial";
  failProvider?: boolean;
  unknownPublication?: boolean;
} = {}) {
  const calls: string[] = [];
  const sources = new Map([[source.sourceId, { ...source }]]);
  const jobs = new Map<string, Phase2Job>();
  let jobBudgetUsed = 0;
  const snapshot: Phase2Snapshot = {
    snapshotId: "snapshot-1",
    sourceId: source.sourceId,
    jobId: "job-1",
    parentSnapshotId: null,
    commitSha: "b".repeat(40),
    licenseIdentity: "MIT",
    coverageStatus: "complete",
    compatibilityFingerprint: source.compatibilityFingerprint,
    manifestSha256: "c".repeat(64),
    objectReceiptSha256: "d".repeat(64),
    status: "committed",
    createdAt: source.createdAt,
  };
  const sourceRepo = {
    async registerSource(input: typeof source) {
      calls.push("register");
      if (!input.displayName.trim()) throw new Error("source configuration is invalid");
      const row = { ...input, permissionStatus: "pending" as const, rightsStatus: "unknown" as const };
      sources.set(row.sourceId, row);
      return row;
    },
    async getSource(id: string) { return sources.get(id) ?? null; },
    async listSources() { return [...sources.values()]; },
    async updateSource(id: string, update: Partial<typeof source>) {
      const row = { ...sources.get(id)!, ...update };
      sources.set(id, row);
      return row;
    },
    async setSourcePermission(id: string, permissionStatus: SourceRecord["permissionStatus"], rightsStatus: SourceRecord["rightsStatus"]) {
      const row = { ...sources.get(id)!, permissionStatus, rightsStatus };
      sources.set(id, row);
      calls.push(`permission:${permissionStatus}:${rightsStatus}`);
      return row;
    },
  } as unknown as SourceRepository;
  const jobRepo = {
    async getJob(id: string) { return jobs.get(id) ?? null; },
    async claimJob(input: {
      jobId: string;
      sourceId: string;
      idempotencyKey: string;
      configRevision: number;
      compatibilityFingerprint: string;
    }) {
      const existing = [...jobs.values()].find((job) =>
        job.sourceId === input.sourceId && job.idempotencyKey === input.idempotencyKey
      );
      if (existing) {
        return existing.configRevision === input.configRevision &&
          existing.compatibilityFingerprint === input.compatibilityFingerprint
          ? { outcome: "existing" as const, job: existing }
          : { outcome: "conflict" as const };
      }
      const current = sources.get(input.sourceId);
      if (!current || current.permissionStatus !== "granted" || current.rightsStatus !== "confirmed" ||
        current.configRevision !== input.configRevision ||
        current.compatibilityFingerprint !== input.compatibilityFingerprint) {
        return { outcome: "unauthorized" as const };
      }
      if (jobBudgetUsed >= 2) return { outcome: "budget_exhausted" as const };
      jobBudgetUsed += 1;
      calls.push("budget:global:jobs");
      const row = {
        ...input,
        status: "queued" as const,
        errorCode: null,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
      };
      jobs.set(row.jobId, row);
      calls.push("create-job");
      return { outcome: "created" as const, job: row };
    },
    async updateJob(id: string, status: Phase2Job["status"], errorCode: string | null = null) {
      calls.push(`job:${status}`);
      const row = { ...jobs.get(id)!, status, errorCode };
      jobs.set(id, row);
      return row;
    },
  } as unknown as JobRepository;
  const snapshotRepo = {
    async listSnapshots() { return [snapshot]; },
    async getSnapshot() { return snapshot; },
  } as unknown as SnapshotRepository;
  const budgets = {
    async reserveBudget(input: { budgetKey: string }) { calls.push(`budget:${input.budgetKey}`); },
    async commitBudgetReservation() {},
  } as unknown as BudgetRepository;
  let providerResult: GitHubDocumentSourceResult = {
    provider: "github-document",
    repository: "example/docs",
    repositoryUrl: "https://github.com/example/docs",
    commit: "b".repeat(40),
    sourceIdentity: "identity",
    license: {
      path: "LICENSE",
      sourceUrl: "https://raw.githubusercontent.com/example/docs/commit/LICENSE",
      content: "MIT License",
      sourceBytes: new TextEncoder().encode("MIT License"),
      sha256: "e".repeat(64),
      gitBlobSha1: "f".repeat(40),
    },
    documents: [{
      path: "docs/index.md",
      sourceUrl: "https://raw.githubusercontent.com/example/docs/commit/docs/index.md",
      sourceBytes: new TextEncoder().encode("# Docs"),
      originalSha256: "e".repeat(64),
      gitBlobSha1: "f".repeat(40),
      markdown: "# Docs",
      convertedSha256: "e".repeat(64),
    }],
    failures: options.coverage === "partial" ? [{ path: "docs/index.md", reason: "timeout" }] : [],
    warnings: [],
    requestCount: 3,
    coverage: options.coverage ?? "complete",
  };
  const snapshotService = {
    async commit(jobId: string) {
      calls.push("snapshot-commit");
      if (providerResult.coverage !== "complete") throw new Error("partial acquisition cannot be committed");
      assert.ok(jobId);
      if (options.unknownPublication) throw new SnapshotPublicationStateUnknownError();
      const completedJob = jobs.get(jobId);
      if (completedJob) jobs.set(jobId, { ...completedJob, status: "complete" });
      return snapshot;
    },
    async readArtifact() {
      return {
        snapshotId: snapshot.snapshotId,
        bytes: new TextEncoder().encode("# manifest"),
        sha256: snapshot.manifestSha256,
        contentType: "application/json",
        fileName: "manifest.json",
      };
    },
  };
  const handler = createPhase2Handler({
    serviceToken: token,
    ownerIdentity: owner,
    sources: sourceRepo,
    jobs: jobRepo,
    snapshots: snapshotRepo,
    budgets,
    snapshotService: snapshotService as never,
    createProvider: async (_source, reserve) => ({
      async acquire() {
        await reserve();
        calls.push("provider");
        if (options.failProvider) throw new Error("sensitive upstream host and token");
        return providerResult;
      },
    }),
    now: () => new Date("2026-11-30T00:00:00.000Z"),
  });
  return { handler, calls, sources, jobs, setProviderResult: (value: GitHubDocumentSourceResult) => { providerResult = value; } };
}

function request(path: string, options: { method?: string; body?: unknown; token?: string; owner?: string; idempotency?: string } = {}) {
  return new Request(`https://neon.example${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...(options.owner === undefined ? {} : { "x-scribe-owner-id": options.owner }),
      ...(options.idempotency === undefined ? {} : { "idempotency-key": options.idempotency }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

test("service auth precedes parsing and database", async () => {
  const { handler, calls } = makeHarness();
  const response = await handler(new Request("https://neon.example/%2f..", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  }));
  assert.equal(response.status, 401);
  assert.deepEqual(calls, []);
});

test("source CRUD does not grant permission", async () => {
  const { handler } = makeHarness();
  const created = await handler(request("/api/v1/sources", {
    method: "POST",
    token,
    owner,
    body: {
      displayName: "Docs",
      owner: "example",
      repository: "docs",
      ref: "main",
      paths: ["docs/index.md"],
      maxDocuments: 1,
    },
  }));
  assert.equal(created.status, 201);
  assert.equal((await created.json() as { permissionStatus: string }).permissionStatus, "pending");
  const listed = await handler(request("/api/v1/sources", { token, owner }));
  assert.equal(listed.status, 200);
});

test("source, update, and permission payload validation errors return 400", async () => {
  const { handler } = makeHarness();
  const sourcePath = `/api/v1/sources/${source.sourceId}`;

  const invalidSource = await handler(request("/api/v1/sources", {
    method: "POST",
    token,
    owner,
    body: {
      displayName: 5,
      owner: "example",
      repository: "docs",
      ref: "main",
      paths: ["docs/index.md"],
      maxDocuments: 1,
    },
  }));
  assert.equal(invalidSource.status, 400);

  const invalidSourceConfiguration = await handler(request("/api/v1/sources", {
    method: "POST",
    token,
    owner,
    body: {
      displayName: "",
      owner: "example",
      repository: "docs",
      ref: "main",
      paths: ["docs/index.md"],
      maxDocuments: 1,
    },
  }));
  assert.equal(invalidSourceConfiguration.status, 400);

  const invalidUpdateVersion = await handler(request(sourcePath, {
    method: "PATCH",
    token,
    owner,
    body: {
      displayName: "Docs",
      owner: "example",
      repository: "docs",
      ref: "main",
      paths: ["docs/index.md"],
      maxDocuments: 1,
      expectedConfigRevision: 0,
      expectedCompatibilityFingerprint: "a".repeat(64),
    },
  }));
  assert.equal(invalidUpdateVersion.status, 400);

  const invalidPermission = await handler(request(`${sourcePath}/permission`, {
    method: "POST",
    token,
    owner,
    body: {
      permissionStatus: "granted",
      rightsStatus: "unknown",
      expectedConfigRevision: 1,
      expectedCompatibilityFingerprint: "a".repeat(64),
    },
  }));
  assert.equal(invalidPermission.status, 400);
});

test("manual sync claims one job and reserves before GitHub", async () => {
  const { handler, calls, sources } = makeHarness();
  sources.set(source.sourceId, { ...source, permissionStatus: "granted", rightsStatus: "confirmed" });
  const response = await handler(request(`/api/v1/sources/${source.sourceId}/sync`, {
    method: "POST",
    token,
    owner,
    idempotency: "request-1",
  }));
  assert.equal(response.status, 202);
  const responseBody = await response.json() as { status: string; jobId: string; snapshotId: string };
  assert.equal(responseBody.status, "complete");
  assert.ok(responseBody.jobId);
  assert.ok(responseBody.snapshotId);
  assert.ok(calls.indexOf("budget:global:jobs") < calls.indexOf("provider"));
  assert.ok(calls.indexOf("budget:global:github_https") < calls.indexOf("provider"));
});

test("manual sync rejects a persisted invalid GitHub source before claiming a budgeted job", async () => {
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
    const { handler, calls, sources } = makeHarness();
    sources.set(source.sourceId, {
      ...source,
      ...invalid,
      permissionStatus: "granted",
      rightsStatus: "confirmed",
    });

    const response = await handler(request(`/api/v1/sources/${source.sourceId}/sync`, {
      method: "POST",
      token,
      owner,
      idempotency: "invalid-source-config",
    }));

    assert.equal(response.status, 400);
    assert.equal(calls.includes("budget:global:jobs"), false);
    assert.equal(calls.includes("create-job"), false);
    assert.equal(calls.includes("provider"), false);
  }
});

test("parallel and sequential same-key sync retries reuse one job without new budget or acquisition", async () => {
  const { handler, calls, sources } = makeHarness();
  sources.set(source.sourceId, { ...source, permissionStatus: "granted", rightsStatus: "confirmed" });
  const path = `/api/v1/sources/${source.sourceId}/sync`;
  const [first, concurrent] = await Promise.all([
    handler(request(path, { method: "POST", token, owner, idempotency: "same-key" })),
    handler(request(path, { method: "POST", token, owner, idempotency: "same-key" })),
  ]);
  assert.equal(first.status, 202);
  assert.equal(concurrent.status, 202);
  const concurrentBodies = await Promise.all([
    first.json() as Promise<Record<string, unknown>>,
    concurrent.json() as Promise<Record<string, unknown>>,
  ]);
  assert.equal(concurrentBodies.filter((body) => body.replayed === true).length, 1);
  const retry = await handler(request(path, { method: "POST", token, owner, idempotency: "same-key" }));
  assert.equal(retry.status, 202);
  assert.equal((await retry.json() as Record<string, unknown>).replayed, true);
  assert.equal(calls.filter((call) => call === "budget:global:jobs").length, 1);
  assert.equal(calls.filter((call) => call === "provider").length, 1);
  sources.set(source.sourceId, {
    ...source,
    permissionStatus: "granted",
    rightsStatus: "confirmed",
    configRevision: 2,
    compatibilityFingerprint: "b".repeat(64),
  });
  const reusedForDifferentRequest = await handler(request(path, {
    method: "POST",
    token,
    owner,
    idempotency: "same-key",
  }));
  assert.equal(reusedForDifferentRequest.status, 409);
  assert.equal(calls.filter((call) => call === "budget:global:jobs").length, 1);
  assert.equal(calls.filter((call) => call === "provider").length, 1);
});

test("job reports safe failure reason", async () => {
  const { handler, calls, sources } = makeHarness({ failProvider: true });
  sources.set(source.sourceId, { ...source, permissionStatus: "granted", rightsStatus: "confirmed" });
  const response = await handler(request(`/api/v1/sources/${source.sourceId}/sync`, {
    method: "POST",
    token,
    owner,
    idempotency: "request-1",
  }));
  assert.equal(response.status, 502);
  assert.ok(calls.includes("job:failed"));
  assert.equal(calls.includes("snapshot-commit"), false);
  assert.equal((await response.text()).includes("sensitive upstream"), false);
});

test("unknown snapshot publication is returned with the same job and does not fail or reacquire it", async () => {
  const { handler, calls, sources, jobs } = makeHarness({ unknownPublication: true });
  sources.set(source.sourceId, { ...source, permissionStatus: "granted", rightsStatus: "confirmed" });
  const path = `/api/v1/sources/${source.sourceId}/sync`;
  const response = await handler(request(path, {
    method: "POST",
    token,
    owner,
    idempotency: "publication-unknown",
  }));
  const body = await response.json() as { error: string; jobId: string };

  assert.equal(response.status, 503);
  assert.equal(body.error, "publication_state_unknown");
  assert.ok(body.jobId);
  assert.ok(jobs.has(body.jobId));
  assert.equal(calls.includes("job:failed"), false);
  assert.equal(calls.filter((call) => call === "provider").length, 1);
  assert.equal(calls.filter((call) => call === "snapshot-commit").length, 1);

  const status = await handler(request(`/api/v1/jobs/${body.jobId}`, { token, owner }));
  assert.equal(status.status, 200);
  assert.equal((await status.json() as Phase2Job).status, "running");
  assert.equal(calls.filter((call) => call === "provider").length, 1);
  assert.equal(calls.filter((call) => call === "snapshot-commit").length, 1);
});

test("partial run keeps latest", async () => {
  const { handler, calls, sources } = makeHarness({ coverage: "partial" });
  sources.set(source.sourceId, { ...source, permissionStatus: "granted", rightsStatus: "confirmed" });
  const response = await handler(request(`/api/v1/sources/${source.sourceId}/sync`, {
    method: "POST",
    token,
    owner,
    idempotency: "request-1",
  }));
  assert.equal(response.status, 409);
  assert.ok(calls.includes("job:partial"));
  assert.equal(calls.includes("snapshot-commit"), false);
  assert.equal(calls.includes("promote"), false);
});

test("owner-only artifact routes bind immutable snapshot", async () => {
  const { handler } = makeHarness();
  const denied = await handler(request(`/api/v1/snapshots/${"snapshot-1"}/artifacts/manifest`, { token }));
  assert.equal(denied.status, 403);
  const allowed = await handler(request(`/api/v1/snapshots/${"snapshot-1"}/artifacts/manifest`, { token, owner }));
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "private, no-store");
  assert.equal(allowed.headers.get("content-disposition"), 'attachment; filename="manifest.json"');
});

test("request body and path are bounded", async () => {
  const { handler, calls } = makeHarness();
  const oversized = new Request("https://neon.example/api/v1/sources", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-scribe-owner-id": owner,
      "content-type": "application/json",
      "content-length": "70000",
    },
    body: JSON.stringify({ value: "x".repeat(65_000) }),
  });
  const tooLarge = await handler(oversized);
  assert.equal(tooLarge.status, 413);
  const invalidPath = await handler(request("/api/v1/sources/%2f..", { token, owner }));
  assert.equal(invalidPath.status, 404);
  assert.deepEqual(calls, []);
});
