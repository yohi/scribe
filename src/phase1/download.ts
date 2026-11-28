export interface R2ObjectBody {
  body: ReadableStream<Uint8Array> | null;
}

export interface DownloadEnv {
  BUNDLE: { get(key: string): Promise<R2ObjectBody | null> };
  ALLOWED_EMAIL: string;
}

export interface AccessContext {
  access?: { getIdentity(): Promise<{ email?: string } | null> };
}

export function createDownloadHandler() {
  return async (request: Request, env: DownloadEnv, context: AccessContext): Promise<Response> => {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/download/bundle.zip") {
      return new Response("Not found", { status: 404, headers: commonHeaders() });
    }
    if (!context.access || !env.ALLOWED_EMAIL) {
      return new Response("Unauthorized", { status: 401, headers: commonHeaders() });
    }
    let identity: { email?: string } | null;
    try {
      identity = await context.access.getIdentity();
    } catch {
      return new Response("Unauthorized", { status: 401, headers: commonHeaders() });
    }
    if (!identity?.email || identity.email.toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase()) {
      return new Response("Forbidden", { status: 403, headers: commonHeaders() });
    }
    const object = await env.BUNDLE.get("phase1/bundle.zip");
    if (!object?.body) return new Response("Bundle unavailable", { status: 404, headers: commonHeaders() });
    return new Response(object.body, {
      status: 200,
      headers: {
        ...commonHeaders(),
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="scribe-phase1-bundle.zip"',
      },
    });
  };
}

function commonHeaders(): HeadersInit {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
}
