import {
  createNeonFunctionHandler,
  type NeonFunctionRoute,
} from "../../src/phase1/neon-function.ts";
import {
  isPublicAddress,
  sameAddress,
  PinnedHttpsTransportError,
  NodePinnedHttpsTransport,
  type GuardedHttpTransport,
} from "../../src/phase1/guarded-http-provider.ts";
import { Pool } from "pg";
import { attachDatabasePool } from "@neon/functions";
import { randomUUID, createHash } from "node:crypto";
import { FixtureProvider } from "../../src/phase1/fixture-provider.ts";
import { acquirePages } from "../../src/phase1/crawl.ts";
import { buildBundle, verifyBundle } from "../../src/phase1/bundle.ts";
import { createStoredZip, readStoredZip } from "../../src/phase1/zip.ts";
import {
  issuePostgresCrawlApproval,
  PostgresConsumeOnceAuthorization,
  PostgresJobRepository,
  type SqlExecutor,
} from "../../src/phase1/postgres-adapters.ts";
import { createNeonS3Client, NeonObjectStorage } from "../../src/phase1/neon-storage.ts";
import type { NeonStorageEnvironment } from "../../src/phase1/neon-storage.ts";
import { ReservedObjectStorage, RESERVED_OBJECT_PREFIX } from "../../src/phase1/reserved-storage.ts";
import {
  createGitHubDocumentAcquisition,
  GitHubDocumentJobRepository,
  PostgresGitHubDocumentAuthorization,
} from "../../src/phase1/github-live-acquisition.ts";
import { createGitHubDocumentProvider } from "../../src/phase1/github-document-provider.ts";

export const SCRIBE_PHASE1_ROUTES: readonly NeonFunctionRoute[] = [
  { method: "GET", path: "/health" },
  { method: "POST", path: "/probe/runtime" },
  { method: "POST", path: "/probe/postgres" },
  { method: "POST", path: "/probe/storage" },
  { method: "POST", path: "/probe/fixture" },
  { method: "GET", path: "/artifact/fixture.zip" },
  { method: "POST", path: "/pilot/opencode/acquire" },
  { method: "GET", path: "/pilot/opencode/bundle.zip" },
  { method: "POST", path: "/pilot/opencode/github/acquire" },
  { method: "GET", path: "/pilot/opencode/github/bundle.zip" },
];

export const SCRIBE_PHASE1_BUCKET = "scribe-phase1";
export const SCRIBE_PHASE1_ARTIFACT_KEY = `${RESERVED_OBJECT_PREFIX}fixture-bundle.zip`;
const FIXTURE_SOURCE_URL = "https://opencode.ai/docs/";
const FIXTURE_CREATED_AT = "2026-01-01T00:00:00.000Z";

type Dispatch = (request: Request) => Promise<Response>;

export interface ScribePhase1Probes {
  runtime: () => Promise<unknown>;
  postgres: () => Promise<unknown>;
  storage: () => Promise<unknown>;
  fixture: () => Promise<unknown>;
  downloadFixture: () => Promise<Uint8Array | null>;
  githubAcquisition?: Pick<
    ReturnType<typeof createGitHubDocumentAcquisition>,
    "acquire" | "getCompletedArtifact"
  >;
}

export interface ScribePhase1Environment extends NeonStorageEnvironment {
  DATABASE_URL?: string;
}

export interface ScribePhase1ProbeDependencies {
  db?: SqlExecutor;
  storage?: Pick<NeonObjectStorage, "put" | "get">;
  runtimeProbe?: () => Promise<unknown>;
  githubAcquisition?: Pick<
    ReturnType<typeof createGitHubDocumentAcquisition>,
    "acquire" | "getCompletedArtifact"
  >;
}

export type ProbeBudgetKey = "runtime_https" | "object_puts" | "object_gets" | "db_test_rows";

export async function consumeProbeBudget(
  db: SqlExecutor,
  key: ProbeBudgetKey,
  amount: number,
): Promise<number> {
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100) {
    throw new Error("probe budget reservation is invalid");
  }
  const result = await db.query(
    `UPDATE scribe_phase1_probe_budget
     SET used_count = used_count + $2
     WHERE budget_key = $1 AND used_count + $2 <= max_count
     RETURNING used_count`,
    [key, amount],
  );
  if (result.rows.length !== 1) throw new Error(`probe budget exhausted or unavailable: ${key}`);
  const usedCount = result.rows[0].used_count;
  if (!Number.isSafeInteger(usedCount)) throw new Error("probe budget result is invalid");
  return usedCount as number;
}

export function createScribePhase1Probes(
  environment: ScribePhase1Environment,
  dependencies: ScribePhase1ProbeDependencies = {},
): ScribePhase1Probes {
  const db = dependencies.db ?? createPostgresExecutor(environment.DATABASE_URL);
  const makeStorage = () => {
    const storage = dependencies.storage ?? new NeonObjectStorage(
      createNeonS3Client(environment),
      SCRIBE_PHASE1_BUCKET,
    );
    return new ReservedObjectStorage(db, {
      put: async (key: string, bytes: Uint8Array, contentType: string) => {
        await consumeProbeBudget(db, "object_puts", 1);
        return storage.put(key, bytes, contentType);
      },
      get: async (key: string) => {
        await consumeProbeBudget(db, "object_gets", 1);
        return storage.get(key);
      },
    }, SCRIBE_PHASE1_BUCKET, () => consumeProbeBudget(db, "db_test_rows", 1));
  };
  const liveStorage = {
    put: async (key: string, bytes: Uint8Array, contentType: string) =>
      makeStorage().put(key, bytes, contentType),
    get: async (key: string) => makeStorage().get(key),
  };
  const githubAcquisition = dependencies.githubAcquisition ?? createGitHubDocumentAcquisition({
    jobs: new GitHubDocumentJobRepository(db),
    authorize: (token) => new PostgresGitHubDocumentAuthorization(db, token),
    createProvider: () => createGitHubDocumentProvider({
      transport: new NodePinnedHttpsTransport(),
      reserveHttpsRequest: () => consumeProbeBudget(db, "runtime_https", 1),
    }),
    reserveJobRow: () => consumeProbeBudget(db, "db_test_rows", 1),
    storage: liveStorage,
  });
  return {
    runtime: dependencies.runtimeProbe ?? createRuntimeSafetyProbe(
      new NodePinnedHttpsTransport(),
      10_000,
      () => consumeProbeBudget(db, "runtime_https", 1),
      (stage) => console.info(JSON.stringify({ probe: "runtime", stage, event: "start" })),
    ),
    postgres: () => runPostgresIntegrationProbe(db),
    storage: async () => runObjectStorageProbe(makeStorage, makeStorage),
    fixture: async () => buildAndStoreFixture(makeStorage()),
    downloadFixture: async () => makeStorage().get(SCRIBE_PHASE1_ARTIFACT_KEY),
    githubAcquisition,
  };
}

function createPostgresExecutor(databaseUrl?: string): SqlExecutor {
  let pool: Pool | undefined;
  let poolAttached = false;
  return {
    query: async (sql, values = []) => {
      if (!databaseUrl) throw new Error("DATABASE_URL is not configured");
      pool ??= new Pool({
        connectionString: databaseUrl,
        max: 3,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
        statement_timeout: 5_000,
        query_timeout: 7_000,
      });
      if (!poolAttached) {
        attachDatabasePool(pool);
        poolAttached = true;
      }
      const result = await pool.query(sql, [...values]);
      return { rows: result.rows, rowCount: result.rowCount };
    },
  };
}

async function runPostgresIntegrationProbe(db: SqlExecutor): Promise<Record<string, unknown>> {
  const approvalIds: string[] = [];
  const jobId = `probe-${randomUUID()}`;
  const jobs = new PostgresJobRepository(db);
  const sourceUrl = FIXTURE_SOURCE_URL;
  const scope = { sourceUrl, pageLimit: 1, depth: 1 };
  let schemaAvailable = false;
  const insertApproval = async (expiresAt = new Date(Date.now() + 5 * 60_000)) => {
    const issued = await issuePostgresCrawlApproval(db, {
      ...scope,
      expiresAt,
      approvedBy: "phase1-runtime-probe",
    });
    approvalIds.push(issued.approvalId);
    return issued;
  };
  try {
    await consumeProbeBudget(db, "db_test_rows", 5);
    await db.query("SELECT 1 FROM scribe_phase1_approvals LIMIT 0");
    await db.query("SELECT 1 FROM scribe_phase1_jobs LIMIT 0");
    schemaAvailable = true;
    await db.query("SELECT 1 AS postgres_runtime_probe");

    const concurrent = await insertApproval();
    const consume = () => new PostgresConsumeOnceAuthorization(db, concurrent.token, scope)
      .consumeOnce(scope);
    const consumed = await Promise.allSettled([consume(), consume()]);
    const consumeOnce = consumed.filter((result) => result.status === "fulfilled").length === 1;
    if (!consumeOnce) throw new Error("PostgreSQL consume-once contention did not produce exactly one winner");

    const scopeApproval = await insertApproval();
    const scopeGuard = new PostgresConsumeOnceAuthorization(db, scopeApproval.token, scope);
    const scopeMismatchRejected = await rejects(scopeGuard.consumeOnce({
      sourceUrl: `${sourceUrl}private/`,
      pageLimit: 1,
      depth: 1,
    }));

    const revoked = await insertApproval();
    await db.query(
      "UPDATE scribe_phase1_approvals SET revoked_at = now() WHERE approval_id = $1",
      [revoked.approvalId],
    );
    const revokedRejected = await rejects(
      new PostgresConsumeOnceAuthorization(db, revoked.token, scope).consumeOnce(scope),
    );

    const expired = await insertApproval();
    await db.query(
      "UPDATE scribe_phase1_approvals SET expires_at = now() - interval '1 second' WHERE approval_id = $1",
      [expired.approvalId],
    );
    const expiredRejected = await rejects(
      new PostgresConsumeOnceAuthorization(db, expired.token, scope).consumeOnce(scope),
    );

    await jobs.create({ jobId, sourceUrl });
    const secondJobRejected = await rejects(jobs.create({ jobId: `${jobId}-second`, sourceUrl }));
    await jobs.markRunning(jobId);
    const artifactKey = `probes/phase1/postgres/${jobId}.zip`;
    const artifactSha256 = createHash("sha256").update(jobId).digest("hex");
    await jobs.markComplete(jobId, artifactKey, artifactSha256);
    const storedJob = await jobs.get(jobId);
    const jobTransition = storedJob?.status === "complete" &&
      storedJob.object_key === artifactKey && storedJob.bundle_sha256?.trim() === artifactSha256;
    if (!scopeMismatchRejected || !revokedRejected || !expiredRejected || !secondJobRejected || !jobTransition) {
      throw new Error("PostgreSQL runtime probe did not satisfy every authorization or job invariant");
    }
    return {
      ok: true,
      consume_once: consumeOnce,
      scope_mismatch_rejected: scopeMismatchRejected,
      revoked_approval_rejected: revokedRejected,
      expired_approval_rejected: expiredRejected,
      one_active_job: secondJobRejected,
      job_transition_and_artifact_metadata: jobTransition,
      test_rows_created: approvalIds.length + 1,
    };
  } finally {
    if (schemaAvailable) {
      if (approvalIds.length) {
        await db.query("DELETE FROM scribe_phase1_approvals WHERE approval_id = ANY($1::uuid[])", [approvalIds]);
      }
      await db.query("DELETE FROM scribe_phase1_jobs WHERE job_id = $1", [jobId]);
    }
  }
}

async function runObjectStorageProbe(
  makeStorage: () => Pick<NeonObjectStorage, "put" | "get">,
  makeIndependentStorage?: () => Pick<NeonObjectStorage, "put" | "get">,
): Promise<Record<string, unknown>> {
  const first = makeStorage();
  const second = makeIndependentStorage?.() ?? first;
  const prefix = `${RESERVED_OBJECT_PREFIX}storage/${randomUUID()}`;
  const keyA = `${prefix}/immutable-a.txt`;
  const keyRace = `${prefix}/race.txt`;
  const a = new TextEncoder().encode("scribe-phase1-storage-A");
  const b = new TextEncoder().encode("scribe-phase1-storage-B");
  const left = new TextEncoder().encode("scribe-phase1-race-left");
  const right = new TextEncoder().encode("scribe-phase1-race-right");
  await first.put(keyA, a, "text/plain");
  const initial = await first.get(keyA);
  if (!equalBytes(initial, a)) throw new Error("Object Storage initial content did not match");
  const identicalPutRejected = await reservationDenied(first.put(keyA, a, "text/plain"));
  const differentPutRejected = await reservationDenied(first.put(keyA, b, "text/plain"));
  const preserved = await first.get(keyA);
  if (!equalBytes(preserved, a)) throw new Error("Object Storage duplicate PUT changed the original object");

  const race = await Promise.allSettled([
    first.put(keyRace, left, "text/plain"),
    second.put(keyRace, right, "text/plain"),
  ]);
  const raceWinnerCount = race.filter((result) => result.status === "fulfilled").length;
  const raceLoser = race.find((result) => result.status === "rejected");
  const raceObject = await first.get(keyRace);
  const raceIntegrity = equalBytes(raceObject, race[0].status === "fulfilled" ? left : right);
  if (!identicalPutRejected || !differentPutRejected || raceWinnerCount !== 1 ||
    raceLoser?.status !== "rejected" || !isReservationDenial(raceLoser.reason) || !raceIntegrity) {
    throw new Error("Object Storage reservation or concurrent-write invariant failed");
  }
  return {
    ok: true,
    reservation_duplicate_puts_rejected: true,
    original_object_preserved: true,
    reservation_gate_single_winner: true,
    storage_native_atomicity: "not_proven",
    object_sha256: createHash("sha256").update(preserved!).digest("hex"),
    probe_keys: 2,
  };
}

async function buildAndStoreFixture(
  storage: Pick<NeonObjectStorage, "put" | "get">,
): Promise<Record<string, unknown>> {
  const records = [
    {
      url: `${FIXTURE_SOURCE_URL}phase1-fixture-a/`,
      status: "completed",
      outcome: "success",
      markdown: "# Synthetic Fixture A\n\nFixture content only.\n",
    },
    {
      url: `${FIXTURE_SOURCE_URL}phase1-fixture-b/`,
      status: "completed",
      outcome: "success",
      markdown: "# Synthetic Fixture B\n\nNo live source content.\n",
    },
  ];
  const provider = FixtureProvider.fromRecords(records);
  const collected = await acquirePages(provider, FIXTURE_SOURCE_URL, 20, { maxPolls: 1 });
  const bundle = await buildBundle({
    sourceUrl: FIXTURE_SOURCE_URL,
    scope: `${FIXTURE_SOURCE_URL}**`,
    createdAt: FIXTURE_CREATED_AT,
    provider: provider.name,
    snapshotIdentity: "neon-phase1-fixture-v1",
    pageLimit: 20,
    records: collected.pages,
    warnings: [],
    failures: collected.failures,
    coverage: collected.coverage,
  });
  if (!await verifyBundle(bundle.files)) throw new Error("fixture bundle checksum verification failed");
  const zip = await createStoredZip(bundle.files);
  const unpacked = readStoredZip(zip);
  if (unpacked.size !== bundle.files.size ||
    [...bundle.files].some(([path, bytes]) => !equalBytes(unpacked.get(path), bytes))) {
    throw new Error("fixture ZIP verification failed");
  }
  const existing = await storage.get(SCRIBE_PHASE1_ARTIFACT_KEY);
  if (existing) {
    if (!equalBytes(existing, zip)) throw new Error("fixed fixture artifact already exists with different content");
  } else {
    await storage.put(SCRIBE_PHASE1_ARTIFACT_KEY, zip, "application/zip");
  }
  const downloaded = await storage.get(SCRIBE_PHASE1_ARTIFACT_KEY);
  if (!equalBytes(downloaded, zip)) throw new Error("stored fixture ZIP integrity verification failed");
  return {
    ok: true,
    pages: collected.pages.length,
    bundle_size_bytes: bundle.sizeBytes,
    bundle_sha256: bundle.sha256,
    zip_size_bytes: zip.byteLength,
    zip_sha256: createHash("sha256").update(zip).digest("hex"),
    downloaded_sha256: createHash("sha256").update(downloaded!).digest("hex"),
    artifact_key: SCRIBE_PHASE1_ARTIFACT_KEY,
  };
}

function isReservationDenial(error: unknown): boolean {
  return error instanceof Error && error.message === "object write reservation denied";
}

async function reservationDenied(operation: Promise<unknown>): Promise<boolean> {
  try {
    await operation;
    return false;
  } catch (error) {
    if (!isReservationDenial(error)) throw error;
    return true;
  }
}

async function rejects(operation: Promise<unknown>): Promise<boolean> {
  try {
    await operation;
    return false;
  } catch {
    return true;
  }
}

function equalBytes(left: Uint8Array | null | undefined, right: Uint8Array): boolean {
  return Boolean(left && left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]));
}

type RuntimeProbeStage = "budget" | "dns" | "public_address" | "https_transport" |
  "tls_connect" | "tls_verification" | "peer_verification" | "http_request" | "response_body" | "http_status";
type RuntimeProbeCode = "failed" | "deadline" | "unsafe_destination" | "peer_mismatch" |
  "tls_unauthorized" | "unexpected_http_status" | "response_limit";

class RuntimeProbeFailure extends Error {
  readonly stage: RuntimeProbeStage;
  readonly code: RuntimeProbeCode;
  constructor(stage: RuntimeProbeStage, code: RuntimeProbeCode) {
    super("runtime probe " + stage + ": " + code);
    this.stage = stage;
    this.code = code;
  }
}

export function createRuntimeSafetyProbe(
  transport: GuardedHttpTransport = new NodePinnedHttpsTransport(),
  deadlineMs = 10_000,
  consumeRequest: () => Promise<unknown> = async () => {},
  reportStage: (stage: RuntimeProbeStage) => void = () => {},
) {
  return async () => {
    const url = new URL("https://example.com/");
    let stage: RuntimeProbeStage = "budget";
    const enter = (next: RuntimeProbeStage) => { stage = next; reportStage(next); };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      enter("budget");
      await consumeRequest();
      timer = setTimeout(() => controller.abort(), deadlineMs);
      enter("dns");
      const addresses = await withAbort(transport.resolve(url.hostname), controller.signal);
      enter("public_address");
      if (!Array.isArray(addresses) || addresses.length === 0 ||
        addresses.some((address) => !isPublicAddress(address))) {
        throw new RuntimeProbeFailure("public_address", "unsafe_destination");
      }
      const pinnedAddress = addresses[0]!;
      enter("https_transport");
      const result = await withAbort(transport.request(url, {
        pinnedAddress,
        maxBytes: 64 * 1024,
        signal: controller.signal,
      }), controller.signal);
      enter("tls_verification");
      if (!result.tlsAuthorized) throw new RuntimeProbeFailure("tls_verification", "tls_unauthorized");
      enter("peer_verification");
      if (!sameAddress(result.remoteAddress, pinnedAddress)) {
        throw new RuntimeProbeFailure("peer_verification", "peer_mismatch");
      }
      enter("response_body");
      if (result.body.byteLength > 64 * 1024) {
        throw new RuntimeProbeFailure("response_body", "response_limit");
      }
      enter("http_status");
      if (result.status < 200 || result.status >= 300 || result.status === 206) {
        throw new RuntimeProbeFailure("http_status", "unexpected_http_status");
      }
      if (controller.signal.aborted) throw new RuntimeProbeFailure(stage, "deadline");
      return {
        ok: true,
        endpoint: url.origin,
        request_count: 1,
        max_response_bytes: 64 * 1024,
        dns_ipv4_count: addresses.filter((address) => !address.includes(":")).length,
        dns_ipv6_count: addresses.filter((address) => address.includes(":")).length,
        pinned_address_family: pinnedAddress.includes(":") ? 6 : 4,
        tls_authorized: true,
        peer_matches_pinned_ip: true,
        status: result.status,
        response_bytes: result.body.byteLength,
        redirect_seen: false,
        redirect_followed: false,
      };
    } catch (error) {
      if (controller.signal.aborted) throw new RuntimeProbeFailure(stage, "deadline");
      if (error instanceof RuntimeProbeFailure) throw error;
      if (error instanceof PinnedHttpsTransportError) throw new RuntimeProbeFailure(error.stage, "failed");
      throw new RuntimeProbeFailure(stage, "failed");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("runtime probe deadline exceeded"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("runtime probe deadline exceeded"));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createScribePhase1Dispatcher(probes: ScribePhase1Probes): Dispatch {
  return async (request) => {
    const path = new URL(request.url).pathname;
    if ((request.method === "POST" && path === "/pilot/opencode/acquire") ||
      (request.method === "GET" && path === "/pilot/opencode/bundle.zip")) {
      return Response.json({ error: "OpenCode website acquisition is disabled" }, { status: 410 });
    }
    if (request.method === "POST" && path === "/pilot/opencode/github/acquire") {
      if (!probes.githubAcquisition) {
        return Response.json({ error: "GitHub document acquisition is not configured" }, { status: 503 });
      }
      if (new URL(request.url).search) return Response.json({ error: "Query parameters are not accepted" }, { status: 400 });
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.byteLength !== 0) return Response.json({ error: "Request body must be empty" }, { status: 400 });
      const approvalToken = request.headers.get("x-scribe-github-authorization");
      if (!approvalToken) return Response.json({ error: "GitHub authorization is required" }, { status: 401 });
      try {
        const result = await probes.githubAcquisition.acquire(approvalToken);
        return Response.json(result, { status: result.status === "complete" ? 200 : 409 });
      } catch {
        return Response.json({ error: "GitHub document acquisition failed" }, { status: 503 });
      }
    }
    if (request.method === "GET" && path === "/pilot/opencode/github/bundle.zip") {
      if (new URL(request.url).search) return Response.json({ error: "Query parameters are not accepted" }, { status: 400 });
      if (!probes.githubAcquisition) {
        return Response.json({ error: "Artifact not found" }, { status: 404 });
      }
      try {
        const bytes = await probes.githubAcquisition.getCompletedArtifact();
        if (!bytes) return Response.json({ error: "Artifact not found" }, { status: 404 });
        return new Response(bytes, {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="scribe-opencode-github-phase1e.zip"',
          },
        });
      } catch {
        return Response.json({ error: "Artifact download failed" }, { status: 503 });
      }
    }
    const probe = {
      "/probe/runtime": probes.runtime,
      "/probe/postgres": probes.postgres,
      "/probe/storage": probes.storage,
      "/probe/fixture": probes.fixture,
    }[path];
    if (probe) {
      try {
        return Response.json(await probe());
      } catch (error) {
        // Only fixed diagnostic labels; never log arbitrary error messages, URL data, or credentials.
        const detail = error instanceof RuntimeProbeFailure
          ? { stage: error.stage, code: error.code }
          : { stage: "probe", code: "failed" };
        console.warn(JSON.stringify({ probe: path, ...detail }));
        return Response.json({ error: "Probe failed", ...detail }, { status: 503 });
      }
    }
    if (request.method === "GET" && path === "/artifact/fixture.zip") {
      try {
        const bytes = await probes.downloadFixture();
        if (!bytes) return Response.json({ error: "Artifact not found" }, { status: 404 });
        return new Response(bytes, {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="scribe-phase1-fixture.zip"',
          },
        });
      } catch {
        return Response.json({ error: "Artifact download failed" }, { status: 503 });
      }
    }
    if (request.method === "GET" && path === "/health") {
      return Response.json({
        status: "ok",
        runtime: process.version,
        live_crawl_enabled: false,
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  };
}

export function createScribePhase1Handler(
  probeToken: string | undefined,
  dispatch: Dispatch = dispatchUnconfigured,
) {
  const apiToken = probeToken && new TextEncoder().encode(probeToken).byteLength >= 32
    ? probeToken
    : undefined;
  return createNeonFunctionHandler({
    apiToken,
    enabled: true,
    maxRequestBytes: 64 * 1024,
    routes: SCRIBE_PHASE1_ROUTES,
    dispatch,
  });
}

const dispatchUnconfigured = createScribePhase1Dispatcher(createScribePhase1Probes(process.env));

const handler = createScribePhase1Handler(process.env.SCRIBE_PROBE_TOKEN);
const scribePhase1Function = { fetch: handler };

export default scribePhase1Function;
