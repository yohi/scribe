import { createHash, timingSafeEqual } from "node:crypto";
import { MAX_PROVIDER_RESPONSE_BYTES, PROVIDER_REQUEST_DEADLINE_MS } from "./limits.ts";

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;

export interface NeonFunctionOptions {
  apiToken?: string;
  enabled?: boolean;
  maxRequestBytes?: number;
  requestBodyTimeoutMs?: number;
  routes?: readonly NeonFunctionRoute[];
  dispatch?: (request: Request) => Promise<Response>;
}

export interface NeonFunctionRoute {
  method: string;
  path: string;
}

export function createNeonFunctionHandler(options: NeonFunctionOptions) {
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const requestBodyTimeoutMs = options.requestBodyTimeoutMs ?? PROVIDER_REQUEST_DEADLINE_MS;
  const routes = options.routes ?? [{ method: "POST", path: "/api/v1/crawl" }];
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1 ||
    maxRequestBytes > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new Error("Neon Function request byte limit is invalid");
  }
  if (!Number.isSafeInteger(requestBodyTimeoutMs) || requestBodyTimeoutMs < 1 ||
    requestBodyTimeoutMs > PROVIDER_REQUEST_DEADLINE_MS) {
    throw new Error("Neon Function request-body deadline is invalid");
  }
  if (!Array.isArray(routes) || routes.length === 0 || routes.some((route) =>
    !route || !/^[A-Z]+$/.test(route.method) || !/^\/[A-Za-z0-9/_.-]*$/.test(route.path)) ||
    new Set(routes.map(({ method, path }) => `${method} ${path}`)).size !== routes.length) {
    throw new Error("Neon Function route allowlist is invalid");
  }

  return async (request: Request): Promise<Response> => {
    if (!options.apiToken) return jsonError("Function authentication is not configured", 503);
    if (!hasBearerToken(request.headers.get("authorization"), options.apiToken)) {
      return jsonError("Unauthorized", 401);
    }
    const pathname = new URL(request.url).pathname;
    if (!routes.some((route) => route.method === request.method && route.path === pathname)) {
      return jsonError("Not found", 404);
    }
    if (options.enabled !== true || !options.dispatch) {
      return jsonError("Neon runtime is disabled pending owner preflight and runtime safety verification", 503);
    }
    const body = await readBoundedBody(request, maxRequestBytes, requestBodyTimeoutMs);
    if ("error" in body) {
      if (body.error === "too_large") return jsonError("Request body exceeds the configured byte limit", 413);
      if (body.error === "deadline") return jsonError("Request body deadline exceeded", 408);
      return jsonError("Request body could not be read", 400);
    }
    try {
      const boundedRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : body.bytes,
        signal: request.signal,
      });
      return withPrivateHeaders(await options.dispatch(boundedRequest));
    } catch {
      return jsonError("Request could not be completed", 503);
    }
  };
}

function hasBearerToken(header: string | null, expectedToken: string): boolean {
  if (!header || !/^Bearer [^\s]+$/i.test(header)) return false;
  const supplied = header.slice(7);
  const expectedDigest = createHash("sha256").update(expectedToken, "utf8").digest();
  const suppliedDigest = createHash("sha256").update(supplied, "utf8").digest();
  return timingSafeEqual(expectedDigest, suppliedDigest);
}

type ReadBodyResult =
  | { bytes: Uint8Array }
  | { error: "too_large" | "deadline" | "read_failed" };

async function readBoundedBody(
  request: Request,
  maxBytes: number,
  timeoutMs: number,
): Promise<ReadBodyResult> {
  if (!request.body) return { bytes: new Uint8Array() };
  const reader = request.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("request body deadline exceeded"));
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { error: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return { error: controller.signal.aborted ? "deadline" : "read_failed" };
  } finally {
    clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

function withPrivateHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}
