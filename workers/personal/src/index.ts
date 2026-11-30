import {
  createAccessJwtVerifier,
  type AccessJwtConfig,
  type Fetcher,
  type OwnerIdentity,
} from "./access-jwt.ts";
import { APP_CSP, APP_HTML, APP_SCRIPT } from "./app.ts";

export interface PersonalWorkerEnvironment {
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE: string;
  OWNER_IDENTITY: string;
  NEON_FUNCTION_ORIGIN: string;
  NEON_SERVICE_TOKEN: string;
}

export interface PersonalWorkerOptions {
  fetcher?: Fetcher;
  now?: () => number;
  verify?: (
    token: string,
    config: AccessJwtConfig,
    now?: number,
  ) => Promise<OwnerIdentity>;
}

const API_BASE = "/api/v1";
const MAX_PROXY_BODY_BYTES = 64 * 1024;
const noStoreHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const encoder = new TextEncoder();

export function createPersonalWorker(options: PersonalWorkerOptions = {}) {
  const fetcher = options.fetcher ?? fetch;
  const verify = options.verify ?? createAccessJwtVerifier(fetcher);
  const now = options.now ?? Date.now;

  return {
    async fetch(request: Request, environment: PersonalWorkerEnvironment): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== "/" && url.pathname !== "/app.js" &&
        !isAllowedApiRoute(request.method, url.pathname)) {
        return errorResponse("Not found", 404);
      }
      if (url.username || url.password || url.search || url.hash || /[%\\\x00-\x20]/.test(url.pathname)) {
        return errorResponse("Not found", 404);
      }

      const token = request.headers.get("cf-access-jwt-assertion");
      if (!token) return errorResponse("Unauthorized", 401);
      try {
        await verify(token, {
          issuer: environment.ACCESS_ISSUER,
          audience: environment.ACCESS_AUDIENCE,
          ownerIdentity: environment.OWNER_IDENTITY,
        }, now());
      } catch {
        return errorResponse("Unauthorized", 401);
      }

      if (url.pathname === "/") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return errorResponse("Method not allowed", 405);
        }
        return new Response(request.method === "HEAD" ? null : APP_HTML, {
          status: 200,
          headers: {
            ...noStoreHeaders,
            "Content-Security-Policy": APP_CSP,
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      }
      if (url.pathname === "/app.js") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return errorResponse("Method not allowed", 405);
        }
        return new Response(request.method === "HEAD" ? null : APP_SCRIPT, {
          status: 200,
          headers: {
            ...noStoreHeaders,
            "Content-Security-Policy": APP_CSP,
            "Content-Type": "text/javascript; charset=utf-8",
          },
        });
      }

      const origin = validateBackendOrigin(environment.NEON_FUNCTION_ORIGIN);
      if (!origin || !environment.NEON_SERVICE_TOKEN ||
        encoder.encode(environment.NEON_SERVICE_TOKEN).byteLength > 4096) {
        return errorResponse("Backend unavailable", 503);
      }
      const bodyResult = validateProxyBody(request);
      if ("response" in bodyResult) return bodyResult.response;

      const headers = new Headers();
      headers.set("authorization", `Bearer ${environment.NEON_SERVICE_TOKEN}`);
      headers.set("x-scribe-owner-id", environment.OWNER_IDENTITY);
      for (const name of ["accept", "content-type", "idempotency-key"]) {
        const value = request.headers.get(name);
        if (value && value.length <= 1024) headers.set(name, value);
      }
      const upstreamUrl = new URL(url.pathname, origin);
      let upstream: Response;
      try {
        upstream = await fetcher(upstreamUrl, {
          method: request.method,
          headers,
          body: bodyResult.stream,
          redirect: "manual",
          ...(bodyResult.stream ? { duplex: "half" as const } : {}),
        });
      } catch {
        return errorResponse("Backend unavailable", 502);
      }

      return proxyResponse(upstream);
    },
  };
}

const runtimeWorker = createPersonalWorker();

export default {
  fetch(request: Request, environment: PersonalWorkerEnvironment): Promise<Response> {
    return runtimeWorker.fetch(request, environment);
  },
};

function isAllowedApiRoute(method: string, path: string): boolean {
  if (method === "GET" && path === `${API_BASE}/sources`) return true;
  if (method === "POST" && path === `${API_BASE}/sources`) return true;
  if (/^\/api\/v1\/sources\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(path)) {
    return method === "PATCH";
  }
  if (/^\/api\/v1\/sources\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/permission$/.test(path) ||
    /^\/api\/v1\/sources\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/sync$/.test(path)) {
    return method === "POST";
  }
  if (/^\/api\/v1\/sources\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/snapshots$/.test(path) ||
    /^\/api\/v1\/jobs\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(path) ||
    /^\/api\/v1\/snapshots\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/documents$/.test(path) ||
    /^\/api\/v1\/snapshots\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/documents\/[a-f0-9]{64}$/.test(path) ||
    /^\/api\/v1\/snapshots\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/artifacts\/(combined|manifest|zip)$/.test(path)) {
    return method === "GET";
  }
  return false;
}

function validateBackendOrigin(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".neon.tech") ||
      url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

function validateProxyBody(
  request: Request,
): { stream?: ReadableStream<Uint8Array> } | { response: Response } {
  if (request.method === "GET" || request.method === "HEAD") {
    const length = request.headers.get("content-length");
    return length && length !== "0"
      ? { response: errorResponse("Request body is not allowed", 400) }
      : {};
  }
  if (!request.body) return {};
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return { response: errorResponse("JSON request body required", 415) };
  }
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_PROXY_BODY_BYTES)) {
    return { response: errorResponse("Request body too large", 413) };
  }
  const reader = request.body.getReader();
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        void reader.cancel().catch(() => {});
        controller.error(new Error("Request body deadline exceeded"));
      }, 10_000);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clearTimeout(timer);
          controller.close();
          reader.releaseLock();
          return;
        }
        bytes += value.byteLength;
        if (bytes > MAX_PROXY_BODY_BYTES) {
          clearTimeout(timer);
          void reader.cancel().catch(() => {});
          controller.error(new Error("Request body too large"));
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        clearTimeout(timer);
        controller.error(error);
      }
    },
    cancel(reason) {
      clearTimeout(timer);
      return reader.cancel(reason);
    },
  });
  return { stream };
}

function proxyResponse(upstream: Response): Response {
  const headers = new Headers(noStoreHeaders);
  const contentType = upstream.headers.get("content-type");
  if (contentType && /^[\w.+-]+\/[\w.+-]+(?:\s*;.*)?$/.test(contentType)) {
    headers.set("Content-Type", contentType);
  } else {
    headers.set("Content-Type", "application/octet-stream");
  }
  const disposition = upstream.headers.get("content-disposition");
  if (disposition && /^(inline|attachment)(?:; filename="[^"\r\n]{1,200}")?$/.test(disposition)) {
    headers.set("Content-Disposition", disposition);
  }
  for (const name of ["etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value && value.length <= 512) headers.set(name, value);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

function errorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: noStoreHeaders });
}
