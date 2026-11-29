import { createHash, randomUUID } from "node:crypto";
import type { ObjectIO } from "../phase1/reserved-storage.ts";
import { MAX_BUNDLE_BYTES } from "../phase1/limits.ts";
import type { BudgetRepository, ObjectReceiptRepository } from "./model.ts";

const KEY_PREFIX = "phase2/snapshots/";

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
    validateKey(key);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BUNDLE_BYTES ||
      !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType)) {
      throw new Error("invalid Phase 2 object content");
    }
    if (await this.receipts.getObjectReceipt(key)) throw new Error("object reservation already exists");

    const body = new Uint8Array(bytes);
    const digest = sha256(body);
    await this.budgets.reserveBudget({
      reservationId: randomUUID(),
      budgetKey: "global:object_puts",
      amount: 1,
      limit: 10,
    });
    await this.receipts.reserveObject(key, digest);
    // Never retry or release an uncertain write; the immutable key remains reserved.
    await this.io.put(key, body, contentType);

    await this.budgets.reserveBudget({
      reservationId: randomUUID(),
      budgetKey: "global:object_gets",
      amount: 1,
      limit: 40,
    });
    const stored = await this.io.get(key);
    if (stored === null || sha256(stored) !== digest) {
      throw new Error("Phase 2 object write could not be verified");
    }
    await this.receipts.commitObject(key, digest);
  }

  async get(key: string): Promise<Uint8Array | null> {
    validateKey(key);
    const receipt = await this.receipts.getObjectReceipt(key);
    if (!receipt) return null;
    if (!receipt.committed || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
      throw new Error("Phase 2 object receipt is not committed");
    }
    await this.budgets.reserveBudget({
      reservationId: randomUUID(),
      budgetKey: "global:object_gets",
      amount: 1,
      limit: 40,
    });
    const stored = await this.io.get(key);
    if (!stored || sha256(stored) !== receipt.sha256) {
      throw new Error("Phase 2 object integrity check failed");
    }
    return new Uint8Array(stored);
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
