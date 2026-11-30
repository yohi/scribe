import { createHash, randomUUID } from "node:crypto";
import type { ObjectIO } from "../phase1/reserved-storage.ts";
import { MAX_BUNDLE_BYTES } from "../phase1/limits.ts";
import type { BudgetRepository, ObjectReceiptRepository } from "./model.ts";

const KEY_PREFIX = "phase2/snapshots/";

export interface Phase2ObjectWrite {
  key: string;
  bytes: Uint8Array;
  contentType: string;
}

export class Phase2ReservedStorage implements ObjectIO {
  private readonly io: ObjectIO;
  private readonly budgets: BudgetRepository;
  private readonly receipts: ObjectReceiptRepository;

  constructor(
    io: ObjectIO,
    budgets: BudgetRepository,
    receipts: ObjectReceiptRepository,
  ) {
    this.io = io;
    this.budgets = budgets;
    this.receipts = receipts;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.putBatch([{ key, bytes, contentType }]);
  }

  async putBatch(objects: readonly Phase2ObjectWrite[]): Promise<void> {
    if (!Array.isArray(objects) || objects.length < 1 || objects.length > 2) {
      throw new Error("invalid Phase 2 object batch");
    }
    const writes = objects.map((object) => {
      validateKey(object.key);
      if (!(object.bytes instanceof Uint8Array) || object.bytes.byteLength > MAX_BUNDLE_BYTES ||
        !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(object.contentType)) {
        throw new Error("invalid Phase 2 object content");
      }
      return { ...object, bytes: new Uint8Array(object.bytes), digest: sha256(object.bytes) };
    });
    if (new Set(writes.map((write) => write.key)).size !== writes.length) {
      throw new Error("duplicate Phase 2 object key");
    }
    for (const write of writes) {
      if (await this.receipts.getObjectReceipt(write.key)) throw new Error("object reservation already exists");
    }
    await this.budgets.reserveBudget({
      reservationId: randomUUID(),
      budgetKey: "global:object_puts",
      amount: writes.length,
      limit: 10,
    });
    await this.budgets.reserveBudget({
      reservationId: randomUUID(),
      budgetKey: "global:object_gets",
      amount: writes.length,
      limit: 40,
    });
    for (const write of writes) await this.receipts.reserveObject(write.key, write.digest);

    for (const write of writes) {
      // Never retry or release an uncertain write; all batch budget stays reserved.
      await this.io.put(write.key, write.bytes, write.contentType);
      const stored = await this.io.get(write.key);
      if (stored === null || sha256(stored) !== write.digest) {
        throw new Error("Phase 2 object write could not be verified");
      }
      await this.receipts.commitObject(write.key, write.digest);
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    const result = await this.getBatch([key]);
    return result.get(key) ?? null;
  }

  async getBatch(keys: readonly string[]): Promise<Map<string, Uint8Array>> {
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 2 ||
      new Set(keys).size !== keys.length) {
      throw new Error("invalid Phase 2 object read batch");
    }
    const expected = new Map<string, string>();
    for (const key of keys) {
      validateKey(key);
      const receipt = await this.receipts.getObjectReceipt(key);
      if (!receipt) return new Map();
      if (!receipt.committed || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
        throw new Error("Phase 2 object receipt is not committed");
      }
      expected.set(key, receipt.sha256);
    }
    await this.budgets.reserveBudget({
      reservationId: randomUUID(),
      budgetKey: "global:object_gets",
      amount: keys.length,
      limit: 40,
    });
    const result = new Map<string, Uint8Array>();
    for (const key of keys) {
      const stored = await this.io.get(key);
      if (!stored || sha256(stored) !== expected.get(key)) {
        throw new Error("Phase 2 object integrity check failed");
      }
      result.set(key, new Uint8Array(stored));
    }
    return result;
  }
}

function validateKey(key: string): void {
  if (typeof key !== "string" || !key.startsWith(KEY_PREFIX) || key.length > 512 ||
    !key.split("/").every((part) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))) {
    throw new Error("object key outside Phase 2 snapshot namespace");
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
