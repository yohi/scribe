export interface AccessJwtConfig {
  issuer: string;
  audience: string;
  ownerIdentity: string;
}

export interface OwnerIdentity {
  email: string;
}

interface AccessJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface AccessJwks {
  keys?: AccessJwk[];
}

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type JwksLoader = (issuer: string, kid: string, now: number) => Promise<AccessJwk>;

const MAX_JWT_BYTES = 16 * 1024;
const MAX_JWKS_BYTES = 32 * 1024;
const JWKS_CACHE_MS = 5 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function verifyAccessJwt(
  token: string,
  config: AccessJwtConfig,
  now = Date.now(),
  fetcher: Fetcher = fetch,
): Promise<OwnerIdentity> {
  return verifyWithLoader(token, config, now, createUncachedJwksLoader(fetcher));
}

export function createAccessJwtVerifier(fetcher: Fetcher = fetch) {
  const loader = createCachedJwksLoader(fetcher);
  return (token: string, config: AccessJwtConfig, now = Date.now()) =>
    verifyWithLoader(token, config, now, loader);
}

async function verifyWithLoader(
  token: string,
  config: AccessJwtConfig,
  now: number,
  loadJwk: JwksLoader,
): Promise<OwnerIdentity> {
  try {
    if (typeof token !== "string" || encoder.encode(token).byteLength > MAX_JWT_BYTES ||
      !Number.isFinite(now)) throw new Error("token");
    validateConfig(config);
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("token");
    const header = parseJsonPart(parts[0]!);
    const claims = parseJsonPart(parts[1]!);
    if (header.alg !== "RS256" || typeof header.kid !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(header.kid)) throw new Error("header");
    if (claims.iss !== config.issuer || !audienceContains(claims.aud, config.audience) ||
      !Number.isFinite(claims.exp) || (claims.exp as number) <= Math.floor(now / 1000) ||
      (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) ||
        (claims.nbf as number) > Math.floor(now / 1000)))) throw new Error("claims");
    if (typeof claims.email !== "string" ||
      claims.email.trim().toLowerCase() !== config.ownerIdentity.trim().toLowerCase()) {
      throw new Error("owner");
    }

    const jwk = await loadJwk(config.issuer, header.kid, now);
    if (jwk.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig") throw new Error("key");
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signature = decodeBase64Url(parts[2]!);
    const validSignature = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      encoder.encode(`${parts[0]}.${parts[1]}`),
    );
    if (!validSignature) throw new Error("signature");
    return { email: claims.email };
  } catch {
    throw new Error("Access authorization failed");
  }
}

function validateConfig(config: AccessJwtConfig): void {
  if (!config || typeof config.issuer !== "string" || typeof config.audience !== "string" ||
    !config.audience.trim() || typeof config.ownerIdentity !== "string" || !config.ownerIdentity.trim()) {
    throw new Error("configuration");
  }
  const issuer = new URL(config.issuer);
  if (issuer.protocol !== "https:" || issuer.origin !== config.issuer ||
    issuer.hostname === "cloudflareaccess.com" || !issuer.hostname.endsWith(".cloudflareaccess.com") ||
    issuer.username || issuer.password || issuer.port || issuer.pathname !== "/") {
    throw new Error("issuer");
  }
}

function audienceContains(value: unknown, expected: string): boolean {
  return typeof value === "string" ? value === expected :
    Array.isArray(value) && value.length <= 16 && value.every((item) => typeof item === "string") &&
    value.includes(expected);
}

function parseJsonPart(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part) || part.length > 12 * 1024) throw new Error("json");
  const parsed: unknown = JSON.parse(decoder.decode(decodeBase64Url(part)));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("json");
  return parsed as Record<string, unknown>;
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error("base64");
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  return output;
}

function createUncachedJwksLoader(fetcher: Fetcher): JwksLoader {
  return async (issuer, kid) => findSigningKey(await fetchJwks(issuer, fetcher), kid);
}

function createCachedJwksLoader(fetcher: Fetcher): JwksLoader {
  let cached: { issuer: string; keys: AccessJwk[]; expiresAt: number } | undefined;
  return async (issuer, kid, now) => {
    if (cached && cached.issuer === issuer && cached.expiresAt > now) {
      const known = cached.keys.find((key) => key.kid === kid);
      if (known) return known;
    }
    const keys = await fetchJwks(issuer, fetcher);
    cached = { issuer, keys, expiresAt: now + JWKS_CACHE_MS };
    return findSigningKey(keys, kid);
  };
}

async function fetchJwks(issuer: string, fetcher: Fetcher): Promise<AccessJwk[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetcher(`${issuer}/cdn-cgi/access/certs`, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (response.status !== 200 ||
      !response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      throw new Error("JWKS unavailable");
    }
    const declared = response.headers.get("content-length");
    if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_JWKS_BYTES)) {
      throw new Error("JWKS too large");
    }
    const bytes = await readBounded(response, MAX_JWKS_BYTES);
    const value = JSON.parse(decoder.decode(bytes)) as AccessJwks;
    if (!Array.isArray(value.keys) || value.keys.length < 1 || value.keys.length > 10) {
      throw new Error("JWKS invalid");
    }
    return value.keys;
  } finally {
    clearTimeout(timer);
  }
}

async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) throw new Error("JWKS body missing");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error("JWKS too large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function findSigningKey(keys: AccessJwk[], kid: string): AccessJwk {
  const key = keys.find((candidate) => candidate.kid === kid);
  if (!key) throw new Error("signing key unavailable");
  return key;
}
