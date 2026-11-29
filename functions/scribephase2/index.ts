import { attachDatabasePool } from "@neon/functions";
import { Pool } from "pg";
import type { ObjectIO } from "../../src/phase1/reserved-storage.ts";
import { NodePinnedHttpsTransport } from "../../src/phase1/guarded-http-provider.ts";
import { createNeonS3Client, NeonObjectStorage } from "../../src/phase1/neon-storage.ts";
import type { NeonStorageEnvironment } from "../../src/phase1/neon-storage.ts";
import type { SqlExecutor } from "../../src/phase1/postgres-adapters.ts";
import { createPhase2Handler, type Phase2ApiDependencies } from "../../src/phase2/api.ts";
import { Phase2ReservedStorage } from "../../src/phase2/phase2-storage.ts";
import { Phase2PostgresRepository } from "../../src/phase2/postgres-repository.ts";
import { SnapshotService } from "../../src/phase2/snapshot-service.ts";
import { createGitHubDocumentProvider } from "../../src/phase1/github-document-provider.ts";

export interface ScribePhase2Environment extends NeonStorageEnvironment {
  DATABASE_URL?: string;
  SCRIBE_PHASE2_SERVICE_TOKEN?: string;
  SCRIBE_PHASE2_OWNER_IDENTITY?: string;
  SCRIBE_PHASE2_BUCKET?: string;
}

export interface ScribePhase2Overrides {
  db?: SqlExecutor;
  objectIO?: ObjectIO;
  api?: Partial<Phase2ApiDependencies>;
}

export function createScribePhase2Handler(
  environment: ScribePhase2Environment,
  overrides: ScribePhase2Overrides = {},
): (request: Request) => Promise<Response> {
  const db = overrides.db ?? createPostgresExecutor(environment.DATABASE_URL);
  const repository = new Phase2PostgresRepository(db);
  const bucket = environment.SCRIBE_PHASE2_BUCKET ?? "scribe-phase2";
  const objectIO = overrides.objectIO ?? createLazyNeonStorage(environment, bucket);
  const storage = new Phase2ReservedStorage(objectIO, repository, repository);
  const snapshotService = new SnapshotService({
    sources: repository,
    jobs: repository,
    snapshots: repository,
    storage,
  });
  const handler = createPhase2Handler({
    serviceToken: environment.SCRIBE_PHASE2_SERVICE_TOKEN,
    ownerIdentity: environment.SCRIBE_PHASE2_OWNER_IDENTITY ?? "",
    sources: repository,
    jobs: repository,
    snapshots: repository,
    budgets: repository,
    snapshotService,
    createProvider: (source, reserveHttpsRequest) => createGitHubDocumentProvider({
      source: {
        owner: source.owner,
        repository: source.repository,
        ref: source.ref,
        paths: source.paths,
        maxDocuments: source.maxDocuments,
      },
      transport: new NodePinnedHttpsTransport(),
      reserveHttpsRequest,
    }),
    ...overrides.api,
  });
  return handler;
}

function createLazyNeonStorage(environment: ScribePhase2Environment, bucket: string): ObjectIO {
  let storage: NeonObjectStorage | undefined;
  const getStorage = () => {
    storage ??= new NeonObjectStorage(createNeonS3Client(environment), bucket);
    return storage;
  };
  return {
    put: (key, bytes, contentType) => getStorage().put(key, bytes, contentType),
    get: (key) => getStorage().get(key),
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

const handler = createScribePhase2Handler(process.env);
export default { fetch: handler };
