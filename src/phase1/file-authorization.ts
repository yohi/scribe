import { open } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConsumeOnceAuthorization } from "./preflight.ts";

/**
 * Local/offline implementation only. Exclusive file creation reserves the
 * approval across processes. This module never removes or reissues a receipt.
 */
export class FileConsumeOnceAuthorization implements ConsumeOnceAuthorization {
  private readonly receiptPath: string;

  constructor(receiptPath: string) {
    if (!receiptPath) throw new Error("consume-once receipt path is required");
    this.receiptPath = receiptPath;
  }

  async consumeOnce(): Promise<void> {
    let receipt;
    try {
      receipt = await open(this.receiptPath, "wx", 0o600);
      await receipt.writeFile(`${JSON.stringify({
        version: 1,
        state: "consumed",
        consumed_at: new Date().toISOString(),
      })}\n`, "utf8");
      await receipt.sync();
      await receipt.close();
      receipt = undefined;

      const directory = await open(dirname(this.receiptPath), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      await receipt?.close().catch(() => {});
      if (isAlreadyExists(error)) {
        throw new Error("crawl authorization was already consumed; no further submission is allowed");
      }
      throw new Error("crawl authorization consumption is unavailable or uncertain; submission blocked");
    }
  }
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { code?: unknown }).code === "EEXIST";
}
