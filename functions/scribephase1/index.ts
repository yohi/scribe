import {
  createNeonFunctionHandler,
  type NeonFunctionRoute,
} from "../../src/phase1/neon-function.ts";
import {
  isPublicAddress,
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

export const SCRIBE_PHASE1_ROUTES: readonly NeonFunctionRoute[] = [
  { method: "GET", path: "/health" },
  { method: "POST", path: "/probe/runtime" },
  { method: "POST", path: "/probe/postgres" },
  { method: "POST", path: "/probe/storage" },
  { method: "POST", path: "/probe/fixture" },
  { method: "GET", path: "/artifact/fixture.zip" },
];

export const SCRIBE_PHASE1_BUCKET = "scribe-phase1";
export const SCRIBE_PHASE1_ARTIFACT_KEY = "probes/phase1/fixture-bundle.zip";
const FIXTURE_SOURCE_URL = "https://opencode.ai/docs/";
const FIXTURE_CREATED_AT = "2026-01-01T00:00:00.000Z";

type Dispatch = (request: Request) => Promise<Response>;

export interface ScribePhase1Probes {
  runtime: () => Promise<unknown>;
  postgres: () => Promise<unknown>;
  storage: () => Promise<unknown>;
  fixture: () => Promise<unknown>;
  downloadFixture: () => Promise<Uint8Array | null>;
}

export interface ScribePhase1Environment extends NeonStorageEnvironment {
  DATABASE_URL?: string;
}

export interface ScribePhase1ProbeDependencies {
  db?: SqlExecutor;
  storage?: Pick<NeonObjectStorage, "put" | "get">;
  runtimeProbe?: () => Promise<unknown>;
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
    return {
      put: async (key: string, bytes: Uint8Array, contentType: string) => {
        await consumeProbeBudget(db, "object_puts", 1);
        return storage.put(key, bytes, contentType);
      },
      get: async (key: string) => {
        await consumeProbeBudget(db, "object_gets", 1);
        return storage.get(key);
      },
    };
  };
  return {
    runtime: dependencies.runtimeProbe ?? createRuntimeSafetyProbe(
      new NodePinnedHttpsTransport(),
      10_000,
      () => consumeProbeBudget(db, "runtime_https", 1),
    ),
    postgres: () => runPostgresIntegrationProbe(db),
    storage: async () => runObjectStorageProbe(makeStorage, makeStorage),
    fixture: async () => buildAndStoreFixture(makeStorage()),
    downloadFixture: async () => makeStorage().get(SCRIBE_PHASE1_ARTIFACT_KEY),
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
  const prefix = `probes/phase1/storage/${randomUUID()}`;
  const keyA = `${prefix}/immutable-a.txt`;
  const keyRace = `${prefix}/race.txt`;
  const a = new TextEncoder().encode("scribe-phase1-storage-A");
  const b = new TextEncoder().encode("scribe-phase1-storage-B");
  const left = new TextEncoder().encode("scribe-phase1-race-left");
  const right = new TextEncoder().encode("scribe-phase1-race-right");
  await first.put(keyA, a, "text/plain");
  const initial = await first.get(keyA);
  if (!equalBytes(initial, a)) throw new Error("Object Storage initial content did not match");
  const identicalPutRejected = await rejects(first.put(keyA, a, "text/plain"));
  const differentPutRejected = await rejects(first.put(keyA, b, "text/plain"));
  const preserved = await first.get(keyA);
  if (!equalBytes(preserved, a)) throw new Error("Object Storage duplicate PUT changed the original object");

  const race = await Promise.allSettled([
    first.put(keyRace, left, "text/plain"),
    second.put(keyRace, right, "text/plain"),
  ]);
  const raceWinnerCount = race.filter((result) => result.status === "fulfilled").length;
  const raceObject = await first.get(keyRace);
  const raceIntegrity = equalBytes(raceObject, left) || equalBytes(raceObject, right);
  if (!identicalPutRejected || !differentPutRejected || raceWinnerCount !== 1 || !raceIntegrity) {
    throw new Error("Object Storage conditional-create or concurrent-write invariant failed");
  }
  return {
    ok: true,
    conditional_duplicate_puts_rejected: true,
    original_object_preserved: true,
    concurrent_put_single_winner: true,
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
    const stored = await Promise.allSettled([
      storage.put(SCRIBE_PHASE1_ARTIFACT_KEY, zip, "application/zip"),
    ]);
    if (stored[0].status === "rejected") {
      const raced = await storage.get(SCRIBE_PHASE1_ARTIFACT_KEY);
      if (!equalBytes(raced, zip)) throw new Error("fixture artifact conditional write did not preserve expected content");
    }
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

export function createRuntimeSafetyProbe(
  transport: GuardedHttpTransport = new NodePinnedHttpsTransport(),
  deadlineMs = 10_000,
  consumeRequest: () => Promise<unknown> = async () => {},
) {
  return async () => {
    const url = new URL("https://example.com/");
    await consumeRequest();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deadlineMs);
    try {
      const addresses = await withAbort(transport.resolve(url.hostname), controller.signal);
      if (!Array.isArray(addresses) || addresses.length === 0 ||
        addresses.some((address) => !isPublicAddress(address))) {
        throw new Error("DNS returned an unsafe, reserved, or invalid destination address");
      }
      const pinnedAddress = addresses[0]!;
      const result = await withAbort(transport.request(url, {
        pinnedAddress,
        maxBytes: 64 * 1024,
        signal: controller.signal,
      }), controller.signal);
      if (!result.tlsAuthorized || result.remoteAddress !== pinnedAddress) {
        throw new Error("TLS authorization or pinned peer verification failed");
      }
      const redirect = result.status >= 300 && result.status < 400;
      return {
        ok: true,
        endpoint: url.origin,
        request_count: 1,
        max_response_bytes: 64 * 1024,
        dns_ipv4_count: addresses.filter((address) => !address.includes(":")).length,
        dns_ipv6_count: addresses.filter((address) => address.includes(":")).length,
        pinned_address_family: pinnedAddress.includes(":") ? 6 : 4,
        tls_authorized: result.tlsAuthorized,
        peer_matches_pinned_ip: result.remoteAddress === pinnedAddress,
        status: result.status,
        response_bytes: result.body.byteLength,
        redirect_seen: redirect,
        redirect_followed: false,
      };
    } finally {
      clearTimeout(timer);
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
    const probe = {
      "/probe/runtime": probes.runtime,
      "/probe/postgres": probes.postgres,
      "/probe/storage": probes.storage,
      "/probe/fixture": probes.fixture,
    }[path];
    if (probe) {
      try {
        return Response.json(await probe());
      } catch {
        return Response.json({ error: "Probe failed" }, { status: 503 });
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
