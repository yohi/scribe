import { randomUUID } from "node:crypto";
import {
  validateGitHubSource,
  type GitHubDocumentSourceResult,
} from "../phase1/github-document-provider.ts";
import {
  SnapshotPublicationStateUnknownError,
  type ArtifactFormat,
  type SnapshotService,
} from "./snapshot-service.ts";
import type {
  BudgetRepository,
  JobRepository,
  SnapshotRepository,
  SourceRecord,
  SourceRepository,
} from "./model.ts";
import { constantTimeStringEqual, hasValidServiceBearer } from "./service-auth.ts";

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const BODY_TIMEOUT_MS = 10_000;

export interface Phase2ApiDependencies {
  serviceToken?: string;
  ownerIdentity: string;
  sources: SourceRepository;
  jobs: JobRepository;
  snapshots: SnapshotRepository;
  budgets: BudgetRepository;
  snapshotService: SnapshotService;
  createProvider(
    source: SourceRecord,
    reserveHttpsRequest: () => Promise<void>,
  ): Promise<{ acquire(): Promise<GitHubDocumentSourceResult> }> |
    { acquire(): Promise<GitHubDocumentSourceResult> };
  now?: () => Date;
  maxRequestBytes?: number;
}

export function createPhase2Handler(
  dependencies: Phase2ApiDependencies,
): (request: Request) => Promise<Response> {
  const maxBodyBytes = dependencies.maxRequestBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > DEFAULT_MAX_BODY_BYTES) {
    throw new Error("Phase 2 request byte limit is invalid");
  }
  const now = dependencies.now ?? (() => new Date());

  return async (request: Request): Promise<Response> => {
    if (!hasValidServiceBearer(request.headers.get("authorization"), dependencies.serviceToken)) {
      return jsonError("Unauthorized", 401);
    }
    if (!constantTimeStringEqual(dependencies.ownerIdentity, request.headers.get("x-scribe-owner-id"))) {
      return jsonError("Forbidden", 403);
    }

    const url = new URL(request.url);
    if (url.origin !== new URL(request.url).origin || /[%\\\x00-\x20]/.test(url.pathname)) {
      return jsonError("Not found", 404);
    }
    const body = await readJsonBody(request, maxBodyBytes);
    if ("error" in body) {
      if (body.error === "too_large") return jsonError("Request body exceeds the configured byte limit", 413);
      if (body.error === "deadline") return jsonError("Request body deadline exceeded", 408);
      if (body.error === "invalid") return jsonError("Request body is invalid", 400);
      return jsonError("Request body could not be read", 400);
    }

    try {
      return await dispatch(request, url.pathname, body.value, dependencies, now);
    } catch (error) {
      const code = safeErrorCode(error);
      const status = code === "budget_exhausted" ? 429 :
        code === "acquisition_failed" ? 502 :
        code === "conflict" ? 409 : 400;
      return jsonError(code, status);
    }
  };
}

async function dispatch(
  request: Request,
  path: string,
  body: unknown,
  dependencies: Phase2ApiDependencies,
  now: () => Date,
): Promise<Response> {
  if (request.method === "GET" && path === "/api/v1/sources") {
    return json([...await dependencies.sources.listSources()]);
  }
  if (request.method === "POST" && path === "/api/v1/sources") {
    const input = parseSource(body);
    const source = await dependencies.sources.registerSource({ ...input, sourceId: randomUUID() });
    return json(source, 201);
  }

  const sourceMatch = /^\/api\/v1\/sources\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?:\/(permission|sync|snapshots))?$/.exec(path);
  if (sourceMatch) {
    const [, sourceId, action] = sourceMatch;
    if (request.method === "PATCH" && !action) {
      const update = parseSourceUpdate(body);
      return json(await dependencies.sources.updateSource(sourceId!, update));
    }
    if (request.method === "POST" && action === "permission") {
      const input = parsePermission(body);
      return json(await dependencies.sources.setSourcePermission(
        sourceId!,
        input.permissionStatus,
        input.rightsStatus,
        request.headers.get("x-scribe-owner-id")!,
        input.expectedConfigRevision,
        input.expectedCompatibilityFingerprint,
      ));
    }
    if (request.method === "POST" && action === "sync") {
      return runManualSync(request, sourceId!, dependencies, now);
    }
    if (request.method === "GET" && action === "snapshots") {
      const source = await dependencies.sources.getSource(sourceId!);
      if (!source) return jsonError("Source unavailable", 404);
      return json(await dependencies.snapshots.listSnapshots(sourceId!));
    }
  }

  const jobMatch = /^\/api\/v1\/jobs\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/.exec(path);
  if (request.method === "GET" && jobMatch) {
    const job = await dependencies.jobs.getJob(jobMatch[1]!);
    return job ? json(job) : jsonError("Job unavailable", 404);
  }

  const documentListMatch = /^\/api\/v1\/snapshots\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/documents$/.exec(path);
  if (request.method === "GET" && documentListMatch) {
    const artifact = await dependencies.snapshotService.readArtifact(documentListMatch[1]!, "manifest");
    const manifest = parseManifest(artifact.bytes);
    return json({
      snapshotId: manifest.snapshot_id,
      documents: manifest.documents.map((document) => ({
        id: document.id,
        sourcePath: document.source_path,
        sourceUrl: document.source_url,
        sha256: document.content_sha256,
        sizeBytes: document.size_bytes,
      })),
    });
  }

  const documentMatch = /^\/api\/v1\/snapshots\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/documents\/([a-f0-9]{64})$/.exec(path);
  if (request.method === "GET" && documentMatch) {
    return artifactResponse(await dependencies.snapshotService.readArtifact(
      documentMatch[1]!,
      "document",
      documentMatch[2]!,
    ));
  }

  const artifactMatch = /^\/api\/v1\/snapshots\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/artifacts\/(combined|manifest|zip)$/.exec(path);
  if (request.method === "GET" && artifactMatch) {
    return artifactResponse(await dependencies.snapshotService.readArtifact(
      artifactMatch[1]!,
      artifactMatch[2] as ArtifactFormat,
    ));
  }
  return jsonError("Not found", 404);
}

async function runManualSync(
  request: Request,
  sourceId: string,
  dependencies: Phase2ApiDependencies,
  now: () => Date,
): Promise<Response> {
  const source = await dependencies.sources.getSource(sourceId);
  if (!source) return jsonError("Source unavailable", 404);
  if (source.permissionStatus !== "granted" || source.rightsStatus !== "confirmed") {
    return jsonError("Source is not authorized for acquisition", 403);
  }
  validateGitHubSource(source);
  const idempotencyKey = request.headers.get("idempotency-key");
  if (!idempotencyKey || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(idempotencyKey)) {
    return jsonError("An idempotency key is required", 400);
  }
  const jobId = randomUUID();
  let claim;
  try {
    claim = await dependencies.jobs.claimJob({
      jobId,
      sourceId,
      idempotencyKey,
      configRevision: source.configRevision,
      compatibilityFingerprint: source.compatibilityFingerprint,
    });
  } catch {
    return jsonError("conflict", 409);
  }
  if (claim.outcome === "existing") {
    return json({ jobId: claim.job.jobId, status: claim.job.status, replayed: true }, 202);
  }
  if (claim.outcome === "conflict" || claim.outcome === "unauthorized") {
    return jsonError("conflict", 409);
  }
  if (claim.outcome === "budget_exhausted") return jsonError("budget_exhausted", 429);
  const job = claim.job;
  try {
    await dependencies.jobs.updateJob(jobId, "running");
  } catch {
    return jsonError("conflict", 409);
  }
  try {
    const provider = await dependencies.createProvider(source, async () => {
      await dependencies.budgets.reserveBudget({
        reservationId: `https:${randomUUID()}`,
        budgetKey: "global:github_https",
        amount: 1,
        limit: 20,
        authorization: {
          sourceId,
          configRevision: source.configRevision,
          compatibilityFingerprint: source.compatibilityFingerprint,
        },
      });
    });
    const result = await provider.acquire();
    if (result.coverage !== "complete" || result.failures.length > 0) {
      await dependencies.jobs.updateJob(jobId, "partial", "incomplete_coverage");
      return json({ error: "partial_acquisition", jobId }, 409);
    }
    const snapshot = await dependencies.snapshotService.commit(jobId, source, result);
    return json({
      jobId: job.jobId,
      status: "complete",
      snapshotId: snapshot.snapshotId,
      finishedAt: now().toISOString(),
    }, 202);
  } catch (error) {
    if (error instanceof SnapshotPublicationStateUnknownError) {
      return json({ error: "publication_state_unknown", jobId }, 503);
    }
    try {
      await dependencies.jobs.updateJob(jobId, "failed", "acquisition_failed");
    } catch {
      // The durable job row remains authoritative if its failure transition is unavailable.
    }
    return json({ error: "acquisition_failed", jobId }, 502);
  }
}

interface SourceInput {
  displayName: string;
  owner: string;
  repository: string;
  ref: string;
  paths: string[];
  maxDocuments: number;
}

interface SourceUpdateInput extends SourceInput {
  expectedConfigRevision: number;
  expectedCompatibilityFingerprint: string;
}

function parseSource(value: unknown): SourceInput {
  assertKeys(value, ["displayName", "owner", "repository", "ref", "paths", "maxDocuments"]);
  const input = value as SourceInput;
  if (typeof input.displayName !== "string" || typeof input.owner !== "string" ||
    typeof input.repository !== "string" || typeof input.ref !== "string" ||
    !Array.isArray(input.paths) || !input.paths.every((item) => typeof item === "string") ||
    !Number.isSafeInteger(input.maxDocuments)) throw new Error("source_invalid");
  return input;
}

function parseSourceUpdate(value: unknown): SourceUpdateInput {
  assertKeys(value, [
    "displayName", "owner", "repository", "ref", "paths", "maxDocuments",
    "expectedConfigRevision", "expectedCompatibilityFingerprint",
  ]);
  const input = value as SourceUpdateInput;
  const source = parseSource({
    displayName: input.displayName,
    owner: input.owner,
    repository: input.repository,
    ref: input.ref,
    paths: input.paths,
    maxDocuments: input.maxDocuments,
  });
  if (!Number.isSafeInteger(input.expectedConfigRevision) || input.expectedConfigRevision < 1 ||
    typeof input.expectedCompatibilityFingerprint !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.expectedCompatibilityFingerprint)) {
    throw new Error("source_version_invalid");
  }
  return { ...source, expectedConfigRevision: input.expectedConfigRevision,
    expectedCompatibilityFingerprint: input.expectedCompatibilityFingerprint };
}

function parsePermission(value: unknown): {
  permissionStatus: "granted" | "revoked" | "pending";
  rightsStatus: "unknown" | "confirmed" | "restricted";
  expectedConfigRevision: number;
  expectedCompatibilityFingerprint: string;
} {
  assertKeys(value, [
    "permissionStatus", "rightsStatus", "expectedConfigRevision", "expectedCompatibilityFingerprint",
  ]);
  const input = value as Record<string, unknown>;
  if (!["granted", "revoked", "pending"].includes(String(input.permissionStatus)) ||
    !["unknown", "confirmed", "restricted"].includes(String(input.rightsStatus)) ||
    (input.permissionStatus === "granted" && input.rightsStatus !== "confirmed") ||
    !Number.isSafeInteger(input.expectedConfigRevision) || Number(input.expectedConfigRevision) < 1 ||
    typeof input.expectedCompatibilityFingerprint !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.expectedCompatibilityFingerprint)) {
    throw new Error("permission_invalid");
  }
  return input as {
    permissionStatus: "granted" | "revoked" | "pending";
    rightsStatus: "unknown" | "confirmed" | "restricted";
    expectedConfigRevision: number;
    expectedCompatibilityFingerprint: string;
  };
}

function assertKeys(value: unknown, allowed: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body_invalid");
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.includes(key)) || allowed.some((key) => !(key in value))) {
    throw new Error("body_invalid");
  }
}

type BodyResult = { value: unknown } | { error: "too_large" | "deadline" | "invalid" | "read_failed" };

async function readJsonBody(request: Request, maxBytes: number): Promise<BodyResult> {
  if (request.method === "GET" || request.method === "HEAD") {
    const declared = request.headers.get("content-length");
    return declared && declared !== "0"
      ? { error: "invalid" }
      : { value: undefined };
  }
  if (!request.body) return { value: undefined };
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return { error: "invalid" };
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return { error: "too_large" };
  const reader = request.body.getReader();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BODY_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("deadline"));
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { error: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return { error: controller.signal.aborted ? "deadline" : "read_failed" };
  } finally {
    clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return { error: "invalid" };
  }
}

function parseManifest(bytes: Uint8Array): {
  snapshot_id: string;
  documents: Array<Record<string, unknown>>;
} {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value.snapshot_id !== "string" || !Array.isArray(value.documents)) {
      throw new Error("invalid manifest");
    }
    return value as { snapshot_id: string; documents: Array<Record<string, unknown>> };
  } catch {
    throw new Error("manifest_invalid");
  }
}

function safeErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "request_failed";
  if ([
    "source_invalid",
    "source_version_invalid",
    "permission_invalid",
    "source configuration is invalid",
    "source permission state is invalid",
    "expected source version is invalid",
  ].includes(error.message)) {
    return "request_failed";
  }
  if (/budget/i.test(error.message)) return "budget_exhausted";
  if (/source|job|snapshot|configuration|permission|rights/i.test(error.message)) {
    return "conflict";
  }
  return "request_failed";
}

function artifactResponse(artifact: {
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
}): Response {
  const safeName = artifact.fileName.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(artifact.bytes, {
    status: 200,
    headers: {
      "Content-Type": artifact.contentType,
      "Content-Disposition": `attachment; filename="${safeName}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function jsonError(message: string, status: number): Response {
  return json({ error: message }, status);
}
