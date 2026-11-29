import { createHash } from "node:crypto";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { isSafeBundlePath } from "./bundle.ts";
import { MAX_BUNDLE_BYTES } from "./limits.ts";

export interface NeonStorageEnvironment {
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_ENDPOINT_URL_S3?: string;
  AWS_REGION?: string;
}

export function createNeonS3Client(environment: NeonStorageEnvironment): S3Client {
  const endpointValue = environment.AWS_ENDPOINT_URL_S3;
  const region = environment.AWS_REGION;
  const accessKeyId = environment.AWS_ACCESS_KEY_ID;
  const secretAccessKey = environment.AWS_SECRET_ACCESS_KEY;
  if (!endpointValue || !region || !accessKeyId || !secretAccessKey) {
    throw new Error("Neon Object Storage configuration is incomplete");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(endpointValue);
  } catch {
    throw new Error("Neon Object Storage endpoint is invalid");
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
    endpoint.search || endpoint.hash || endpoint.port) {
    throw new Error("Neon Object Storage endpoint must be a credential-free HTTPS origin");
  }
  const config: S3ClientConfig = {
    endpoint: endpoint.origin,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
  };
  return new S3Client(config);
}

export class NeonObjectStorage {
  private readonly client: Pick<S3Client, "send">;
  private readonly bucket: string;
  private readonly maxObjectBytes: number;

  constructor(
    client: Pick<S3Client, "send">,
    bucket: string,
    maxObjectBytes = MAX_BUNDLE_BYTES,
  ) {
    if (!bucket || bucket.length > 255) throw new Error("private object bucket name is required");
    if (!Number.isSafeInteger(maxObjectBytes) || maxObjectBytes < 1 ||
      maxObjectBytes > MAX_BUNDLE_BYTES) {
      throw new Error("object storage byte limit exceeds the existing bundle safety cap");
    }
    this.client = client;
    this.bucket = bucket;
    this.maxObjectBytes = maxObjectBytes;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.validateKey(key);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > this.maxObjectBytes) {
      throw new Error("object exceeds storage byte limit");
    }
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType)) {
      throw new Error("object content type is invalid");
    }
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: bytes,
      ContentType: contentType,
      CacheControl: "private, no-store",
      Metadata: { sha256: sha256(bytes) },
    }));
  }

  async get(key: string): Promise<Uint8Array | null> {
    this.validateKey(key);
    let result;
    try {
      result = await this.client.send(new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }));
    } catch (error) {
      if (isMissingObject(error)) return null;
      throw new Error("private object read failed");
    }
    if (result.ContentLength === undefined || result.ContentLength > this.maxObjectBytes ||
      !result.Body || typeof result.Body.transformToByteArray !== "function") {
      throw new Error("stored object metadata is missing or exceeds the byte limit");
    }
    const bytes = await result.Body.transformToByteArray();
    if (bytes.byteLength !== result.ContentLength || bytes.byteLength > this.maxObjectBytes) {
      throw new Error("stored object size did not match bounded metadata");
    }
    const expectedDigest = result.Metadata?.sha256;
    if (expectedDigest && expectedDigest !== sha256(bytes)) {
      throw new Error("stored object SHA-256 verification failed");
    }
    return bytes;
  }

  private validateKey(key: string): void {
    if (!key || key.length > 512 || !isSafeBundlePath(key)) {
      throw new Error("object key is not a safe relative path");
    }
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isMissingObject(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "name" in error && ["NoSuchKey", "NotFound"].includes(String(error.name));
}
