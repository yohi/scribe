import { createHash, timingSafeEqual } from "node:crypto";

export function hasValidServiceBearer(header: string | null, expectedToken: string | undefined): boolean {
  if (!expectedToken || Buffer.byteLength(expectedToken, "utf8") < 32 ||
    !header || !/^Bearer [^\s]+$/i.test(header)) {
    return false;
  }
  const supplied = header.slice(7);
  const expectedDigest = createHash("sha256").update(expectedToken, "utf8").digest();
  const suppliedDigest = createHash("sha256").update(supplied, "utf8").digest();
  return timingSafeEqual(expectedDigest, suppliedDigest);
}

export function constantTimeStringEqual(expected: string | undefined, supplied: string | null): boolean {
  if (!expected || !supplied || Buffer.byteLength(expected, "utf8") > 1024 ||
    Buffer.byteLength(supplied, "utf8") > 1024) return false;
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const suppliedDigest = createHash("sha256").update(supplied, "utf8").digest();
  return timingSafeEqual(expectedDigest, suppliedDigest);
}
