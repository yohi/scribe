import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { createPersonalWorker } from "../workers/personal/src/index.ts";
import { verifyAccessJwt } from "../workers/personal/src/access-jwt.ts";

const issuer = "https://scribe-team.cloudflareaccess.com";
const audience = "access-app-audience";
const ownerIdentity = "owner@example.com";
const serviceToken = "backend-secret-that-must-never-reach-the-browser";
const neonOrigin = "https://branch-personal.compute.us-east-2.aws.neon.tech";
const now = Date.UTC(2026, 10, 30, 12, 0, 0);
const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 0x10001 });
const publicJwk = pair.publicKey.export({ format: "jwk" });
const signingKid = "test-access-key";
const jwks = { keys: [{ ...publicJwk, kid: signingKid, alg: "RS256", use: "sig" }] };

function makeToken(claimOverrides: Record<string, unknown> = {}, corruptSignature = false): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: signingKid }));
  const payload = base64url(JSON.stringify({
    iss: issuer,
    aud: [audience],
    exp: Math.floor(now / 1000) + 600,
    nbf: Math.floor(now / 1000) - 10,
    email: ownerIdentity,
    ...claimOverrides,
  }));
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(pair.privateKey);
  if (corruptSignature) signature[0] ^= 0xff;
  return `${signingInput}.${signature.toString("base64url")}`;
}

function accessFetch(input: RequestInfo | URL): Promise<Response> {
  assert.equal(String(input), `${issuer}/cdn-cgi/access/certs`);
  return Promise.resolve(Response.json(jwks));
}

function validRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", makeToken());
  return new Request(`https://personal.example${path}`, { ...init, headers });
}

function env(overrides: Record<string, string> = {}) {
  return {
    ACCESS_ISSUER: issuer,
    ACCESS_AUDIENCE: audience,
    OWNER_IDENTITY: ownerIdentity,
    NEON_FUNCTION_ORIGIN: neonOrigin,
    NEON_SERVICE_TOKEN: serviceToken,
    ...overrides,
  };
}

test("Access JWT validates signature issuer audience expiry owner", async () => {
  const config = { issuer, audience, ownerIdentity };
  const identity = await verifyAccessJwt(makeToken(), config, now, accessFetch);
  assert.deepEqual(identity, { email: ownerIdentity });

  for (const [claims, corrupt] of [
    [{ iss: "https://attacker.cloudflareaccess.com" }, false],
    [{ aud: "other-app" }, false],
    [{ exp: Math.floor(now / 1000) - 1 }, false],
    [{ nbf: Math.floor(now / 1000) + 60 }, false],
    [{ email: "other@example.com" }, false],
    [{ email: undefined }, false],
    [{}, true],
  ] as const) {
    await assert.rejects(verifyAccessJwt(makeToken(claims, corrupt), config, now, accessFetch));
  }
});

test("unauthenticated API never contacts Neon", async () => {
  let backendCalls = 0;
  const worker = createPersonalWorker({
    fetcher: async () => {
      backendCalls += 1;
      return Response.json({});
    },
  });
  const response = await worker.fetch(new Request("https://personal.example/api/v1/sources"), env());
  assert.equal(response.status, 401);
  assert.equal(backendCalls, 0);
});

test("backend secret is not in HTML or response", async () => {
  const worker = createPersonalWorker({ fetcher: accessFetch, now: () => now });
  const response = await worker.fetch(validRequest("/", { method: "GET" }), env());
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(html.includes(serviceToken), false);
  assert.equal(html.includes("scribe-service"), false);
});

test("proxy sets service auth and strips client auth headers", async () => {
  let backendRequest: Request | undefined;
  const worker = createPersonalWorker({
    now: () => now,
    fetcher: async (input, init) => {
      if (String(input) === `${issuer}/cdn-cgi/access/certs`) return Response.json(jwks);
      backendRequest = new Request(input, init);
      return new Response("private response", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="document.md"',
          "set-cookie": "secret=bad",
          "cache-control": "public",
        },
      });
    },
  });
  const response = await worker.fetch(validRequest("/api/v1/sources", {
    method: "GET",
    headers: {
      authorization: "Bearer browser-controlled",
      "x-scribe-owner-id": "attacker@example.com",
      cookie: "CF_Authorization=ignored",
    },
  }), env());

  assert.ok(backendRequest);
  assert.equal(backendRequest!.url, `${neonOrigin}/api/v1/sources`);
  assert.equal(backendRequest!.headers.get("authorization"), `Bearer ${serviceToken}`);
  assert.equal(backendRequest!.headers.get("x-scribe-owner-id"), ownerIdentity);
  assert.equal(backendRequest!.headers.get("cookie"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(await response.text(), "private response");
});

test("proxy forwards bounded JSON only to the configured Neon origin", async () => {
  let backendUrl = "";
  let backendBody = "";
  const worker = createPersonalWorker({
    now: () => now,
    fetcher: async (input, init) => {
      if (String(input) === `${issuer}/cdn-cgi/access/certs`) return Response.json(jwks);
      backendUrl = String(input);
      const request = new Request(input, init);
      backendBody = await request.text();
      return Response.json({ ok: true });
    },
  });
  const response = await worker.fetch(validRequest("/api/v1/sources", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "source-create-1",
      "x-forwarded-host": "attacker.invalid",
    },
    body: JSON.stringify({
      displayName: "Personal notes",
      owner: "example",
      repository: "notes",
      ref: "main",
      paths: ["README.md"],
      maxDocuments: 1,
    }),
  }), env());

  assert.equal(response.status, 200);
  assert.equal(backendUrl, `${neonOrigin}/api/v1/sources`);
  assert.equal(backendBody.includes("Personal notes"), true);
});

test("invalid configured backend origin fails closed", async () => {
  let backendCalls = 0;
  const worker = createPersonalWorker({
    now: () => now,
    fetcher: async (input) => {
      if (String(input) === `${issuer}/cdn-cgi/access/certs`) return Response.json(jwks);
      backendCalls += 1;
      return Response.json({});
    },
  });
  const response = await worker.fetch(validRequest("/api/v1/sources"), env({
    NEON_FUNCTION_ORIGIN: "https://attacker.invalid",
  }));
  assert.equal(response.status, 503);
  assert.equal(backendCalls, 0);
});

test("unknown route fails closed", async () => {
  let calls = 0;
  const worker = createPersonalWorker({
    now: () => now,
    fetcher: async () => {
      calls += 1;
      return Response.json(jwks);
    },
  });
  const response = await worker.fetch(validRequest("/admin/export"), env());
  assert.equal(response.status, 404);
  assert.equal(calls, 0);
});

function base64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}
