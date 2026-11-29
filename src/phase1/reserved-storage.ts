import { createHash, randomUUID } from "node:crypto";
import type { SqlExecutor } from "./postgres-adapters.ts";

export const RESERVED_OBJECT_PREFIX = "probes/phase1/reserved-v1/";
export interface ObjectIO {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
}

/** A durable, non-reissuable reservation; all application writers must use it. */
export class ReservedObjectStorage implements ObjectIO {
  private readonly db: SqlExecutor;
  private readonly io: ObjectIO;
  private readonly bucket: string;
  private readonly reserveRowBudget: () => Promise<unknown>;

  constructor(db: SqlExecutor, io: ObjectIO, bucket: string, reserveRowBudget: () => Promise<unknown>) {
    this.db = db;
    this.io = io;
    this.bucket = bucket;
    this.reserveRowBudget = reserveRowBudget;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.validateKey(key);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 8 * 1024 * 1024 ||
      !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType)) {
      throw new Error("invalid reserved object content");
    }
    const body = new Uint8Array(bytes);
    const digest = sha256(body);
    const reservation = randomUUID();
    await this.reserveRowBudget();
    const claimed = await this.db.query(
      `INSERT INTO scribe_phase1_object_reservations (bucket, object_key, reservation_id, sha256)
       VALUES ($1, $2, $3, $4) ON CONFLICT (bucket, object_key) DO NOTHING
       RETURNING reservation_id`,
      [this.bucket, key, reservation, digest],
    );
    if (claimed.rows.length !== 1 || claimed.rows[0].reservation_id !== reservation) {
      throw new Error("object write reservation denied");
    }
    // Never release the reservation, including after an ambiguous DB or storage failure.
    if (await this.io.get(key) !== null) throw new Error("unregistered object already exists");
    await this.io.put(key, body, contentType);
    const stored = await this.io.get(key);
    if (stored === null || sha256(stored) !== digest) throw new Error("reserved object verification failed");
    const committed = await this.db.query(
      `UPDATE scribe_phase1_object_reservations SET committed_at = now()
       WHERE bucket = $1 AND object_key = $2 AND reservation_id = $3 AND sha256 = $4
         AND committed_at IS NULL RETURNING reservation_id`,
      [this.bucket, key, reservation, digest],
    );
    if (committed.rows.length !== 1 || committed.rows[0].reservation_id !== reservation) {
      throw new Error("object publication confirmation failed");
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    this.validateKey(key);
    const result = await this.db.query(
      `SELECT sha256, committed_at FROM scribe_phase1_object_reservations
       WHERE bucket = $1 AND object_key = $2`, [this.bucket, key],
    );
    if (result.rows.length === 0) return null;
    const receipt = result.rows[0];
    if (result.rows.length !== 1 || receipt.committed_at == null ||
      typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
      throw new Error("object publication is not confirmed");
    }
    const stored = await this.io.get(key);
    if (stored === null || sha256(stored) !== receipt.sha256) throw new Error("published object verification failed");
    return stored;
  }

  private validateKey(key: string): void {
    if (this.bucket !== "scribe-phase1" || !key.startsWith(RESERVED_OBJECT_PREFIX) || key.length > 512 ||
      !key.split("/").every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part)) ||
      key.length <= RESERVED_OBJECT_PREFIX.length) {
      throw new Error("object key outside reserved namespace");
    }
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
