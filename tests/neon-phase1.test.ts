import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  GuardedHttpProvider,
  isPublicAddress,
  type GuardedHttpTransport,
} from "../src/phase1/guarded-http-provider.ts";
import { convertHtmlToMarkdown, extractPageLinks, sanitizeFetchedMarkdown } from "../src/phase1/html-markdown.ts";
import { createNeonFunctionHandler } from "../src/phase1/neon-function.ts";
import { NeonObjectStorage } from "../src/phase1/neon-storage.ts";
import {
  PostgresConsumeOnceAuthorization,
  PostgresJobRepository,
  type SqlExecutor,
} from "../src/phase1/postgres-adapters.ts";
import { acquirePages, type CrawlRequest } from "../src/phase1/crawl.ts";

const rootUrl = "https://opencode.ai/docs/";
const crawlRequest: CrawlRequest = {
  url: rootUrl,
  limit: 20,
  depth: 2,
  render: false,
  formats: ["markdown"],
  source: "links",
  crawlPurposes: ["search"],
  contentUse: "reference",
  options: {
    includeExternalLinks: false,
    includeSubdomains: false,
    includePatterns: [`${rootUrl}**`],
  },
};

const enabledForOfflineTests = {
  liveEnabled: true,
  planVerified: true,
  budgetVerified: true,
  networkSafetyVerified: true,
};

function authorizedProvider(transport: GuardedHttpTransport) {
  let consumed = 0;
  const provider = new GuardedHttpProvider({
    transport,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: { consumeOnce: async () => { consumed += 1; } },
    jobTimeoutMs: 2_000,
  });
  return { provider, consumed: () => consumed };
}

function response(
  url: string,
  body: string,
  contentType = "text/markdown; charset=utf-8",
  overrides: Partial<Awaited<ReturnType<GuardedHttpTransport["request"]>>> = {},
) {
  return {
    status: 200,
    headers: { "content-type": contentType },
    body: new TextEncoder().encode(body),
    remoteAddress: "8.8.8.8",
    tlsAuthorized: true,
    ...overrides,
  };
}

function transportFor(
  request: GuardedHttpTransport["request"],
  addresses: readonly string[] = ["8.8.8.8"],
) {
  const calls: Array<{ url: string; pinnedAddress: string }> = [];
  const transport: GuardedHttpTransport = {
    resolve: async () => addresses,
    request: async (url, options) => {
      calls.push({ url: url.href, pinnedAddress: options.pinnedAddress });
      return request(url, options);
    },
  };
  return { transport, calls };
}

test("only global unicast IPv4 and IPv6 addresses pass the destination check", () => {
  for (const address of [
    "10.0.0.1",
    "127.0.0.1",
    "169.254.1.2",
    "100.64.0.1",
    "192.0.2.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
    "2001:2::1",
    "::ffff:8.8.8.8",
  ]) assert.equal(isPublicAddress(address), false, `${address} must be denied`);
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  assert.equal(isPublicAddress("not-an-ip"), false);
});

test("guarded HTTP refuses to start by default, before consuming approval or making a request", async () => {
  let calls = 0;
  const transport = transportFor(async () => {
    calls += 1;
    return response(rootUrl, "# docs");
  }).transport;
  const provider = new GuardedHttpProvider({ transport });
  await assert.rejects(provider.submit(crawlRequest), /disabled|preflight|authorization/i);
  assert.equal(calls, 0);
});

test("mixed public/private DNS answers are all rejected before connection", async () => {
  let requestCalls = 0;
  const { transport } = transportFor(async () => {
    requestCalls += 1;
    return response(rootUrl, "# docs");
  }, ["8.8.8.8", "10.0.0.1"]);
  const { provider } = authorizedProvider(transport);
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.match(result.failures[0]?.reason ?? "", /address|DNS|destination/i);
  assert.equal(requestCalls, 0);
});

test("connection peer must match the DNS-pinned IP and TLS must be authorized", async () => {
  for (const overrides of [
    { remoteAddress: "1.1.1.1" },
    { tlsAuthorized: false },
  ]) {
    const { transport } = transportFor(async () => response(rootUrl, "# docs", undefined, overrides));
    const { provider } = authorizedProvider(transport);
    const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
    assert.match(result.failures[0]?.reason ?? "", /peer|TLS|connection/i);
  }
});

test("redirects are manual, re-resolved, and rejected when leaving the approved scope", async () => {
  let requests = 0;
  const { transport, calls } = transportFor(async (url) => {
    requests += 1;
    return response(url.href, "", undefined, {
      status: 302,
      headers: { location: "https://outside.example/private/" },
    });
  });
  const { provider } = authorizedProvider(transport);
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.match(result.failures[0]?.reason ?? "", /scope|redirect/i);
  assert.equal(requests, 1);
  assert.equal(calls.length, 1);
});

test("valid in-scope redirects re-resolve and pin every hop", async () => {
  const resolvedHosts: string[] = [];
  let requestIndex = 0;
  const transport: GuardedHttpTransport = {
    resolve: async (hostname) => {
      resolvedHosts.push(hostname);
      return ["8.8.8.8"];
    },
    request: async (url) => {
      requestIndex += 1;
      return requestIndex === 1
        ? response(url.href, "", undefined, {
          status: 302,
          headers: { location: `${rootUrl}guide/` },
        })
        : response(url.href, "# Guide");
    },
  };
  const { provider } = authorizedProvider(transport);
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.deepEqual(resolvedHosts, ["opencode.ai", "opencode.ai"]);
  assert.equal(result.pages[0].finalUrl, `${rootUrl}guide/`);
});

test("HTTP request uses the pinned direct transport even when proxy environment values exist", async () => {
  const previous = {
    http: process.env.HTTP_PROXY,
    https: process.env.HTTPS_PROXY,
    all: process.env.ALL_PROXY,
  };
  process.env.HTTP_PROXY = "http://127.0.0.1:9";
  process.env.HTTPS_PROXY = "http://127.0.0.1:9";
  process.env.ALL_PROXY = "http://127.0.0.1:9";
  try {
    let calls = 0;
    const { transport } = transportFor(async (_url, options) => {
      calls += 1;
      assert.equal(options.pinnedAddress, "8.8.8.8");
      return response(rootUrl, "# Docs");
    });
    const { provider } = authorizedProvider(transport);
    const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
    assert.equal(calls, 1);
    assert.equal(result.pages.length, 1);
  } finally {
    if (previous.http === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = previous.http;
    if (previous.https === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previous.https;
    if (previous.all === undefined) delete process.env.ALL_PROXY;
    else process.env.ALL_PROXY = previous.all;
  }
});

test("provider bounds response bytes and aborts a stalled request at its deadline", async () => {
  const oversized = transportFor(async () => response(rootUrl, "x".repeat(4 * 1024 * 1024 + 1)));
  const { provider: oversizedProvider } = authorizedProvider(oversized.transport);
  const oversizedResult = await acquirePages(oversizedProvider, rootUrl, 20, { maxPolls: 1 });
  assert.match(oversizedResult.failures[0]?.reason ?? "", /byte limit/i);

  let observedAbort = false;
  const stalled: GuardedHttpTransport = {
    resolve: async () => ["8.8.8.8"],
    request: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        observedAbort = true;
        reject(new Error("aborted"));
      }, { once: true });
    }),
  };
  const { provider: stalledProvider } = authorizedProvider(stalled);
  const stalledResult = await acquirePages(stalledProvider, rootUrl, 20, { maxPolls: 1 });
  assert.match(stalledResult.failures[0]?.reason ?? "", /deadline|abort|timed out/i);
  assert.equal(observedAbort, true);
});

test("provider deadline also bounds a DNS resolver that never settles", async () => {
  const stalledResolver: GuardedHttpTransport = {
    resolve: async () => new Promise<readonly string[]>(() => {}),
    request: async () => {
      throw new Error("request must not run while DNS is unresolved");
    },
  };
  const provider = new GuardedHttpProvider({
    transport: stalledResolver,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: { consumeOnce: async () => {} },
    jobTimeoutMs: 30,
  });
  const crawl = acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  const settled = await Promise.race([
    crawl.then(() => true, () => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 150)),
  ]);
  assert.equal(settled, true, "crawl should finish without waiting for the resolver");
  const result = await crawl;
  assert.match(result.failures[0]?.reason ?? "", /deadline|DNS/i);
});

test("provider enforces page and depth ceilings and consumes approval once per job", async () => {
  const { transport } = transportFor(async (url) => response(url.href, `
    <h1>Page</h1><a href="${rootUrl}guide/">guide</a><a href="https://outside.example/">outside</a>
  `, "text/html"));
  const { provider, consumed } = authorizedProvider(transport);
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.ok(result.pages.length <= 20);
  assert.equal(consumed(), 1);
  await assert.rejects(provider.submit(crawlRequest), /one live|one job|already submitted/i);
  assert.equal(consumed(), 1);
});

test("native Markdown is preserved and HTML is converted with safe bounded link extraction", () => {
  const html = `
    <html><head><script>alert(1)</script><style>body{display:none}</style></head>
    <body><nav>noise</nav><main><h1>Guide</h1><pre><code class="language-ts">const x = 1;</code></pre>
    <a href="/docs/next/">next</a><a href="javascript:alert(1)">bad</a></main></body></html>`;
  const markdown = convertHtmlToMarkdown(html);
  assert.match(markdown, /# Guide/);
  assert.match(markdown, /const x = 1;/);
  assert.doesNotMatch(markdown, /alert\(1\)|display:none|noise/);
  assert.deepEqual(extractPageLinks(html, rootUrl), [`${rootUrl}next/`]);
  assert.equal(sanitizeFetchedMarkdown("# Already Markdown\n"), "# Already Markdown\n");
});

test("PostgreSQL approval uses a hashed capability and conditional consume-once update", async () => {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: SqlExecutor = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      return { rows: [{ approval_id: "approval-1" }], rowCount: 1 };
    },
  };
  const token = "offline-test-approval-token";
  const approval = new PostgresConsumeOnceAuthorization(db, token, {
    sourceUrl: rootUrl,
    pageLimit: 20,
    depth: 2,
  });
  await approval.consumeOnce();
  assert.match(calls[0].sql, /UPDATE[\s\S]*consumed_at IS NULL[\s\S]*expires_at > now\(\)[\s\S]*RETURNING/i);
  assert.equal(calls[0].values[0], createHash("sha256").update(token).digest("hex"));
  assert.equal(JSON.stringify(calls[0].values).includes(token), false);
  assert.equal(calls[0].values[1], rootUrl);

  const unavailable: SqlExecutor = { query: async () => ({ rows: [], rowCount: 0 }) };
  await assert.rejects(
    new PostgresConsumeOnceAuthorization(unavailable, token, { sourceUrl: rootUrl, pageLimit: 20, depth: 2 }).consumeOnce(),
    /already|expired|unavailable|approval/i,
  );
});

test("PostgreSQL job repository inserts bounded status and schema permits only one active job", async () => {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: SqlExecutor = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      return { rows: [{ job_id: "job-1", status: "queued" }], rowCount: 1 };
    },
  };
  const jobs = new PostgresJobRepository(db);
  await jobs.create({ jobId: "job-1", sourceUrl: rootUrl });
  assert.match(calls[0].sql, /INSERT INTO scribe_phase1_jobs/i);
  assert.match(calls[0].sql, /queued/i);
  assert.equal(calls[0].values[0], "job-1");
  const schema = await readFile(new URL("../src/phase1/postgres-schema.sql", import.meta.url), "utf8");
  assert.match(schema, /CREATE UNIQUE INDEX[\s\S]*WHERE status IN \('queued', 'running'\)/i);
});

test("Neon Function rejects missing auth and stays disabled even for an authorized caller", async () => {
  let dispatched = 0;
  const handler = createNeonFunctionHandler({
    apiToken: "test-only-token",
    enabled: false,
    dispatch: async () => {
      dispatched += 1;
      return Response.json({ ok: true });
    },
  });
  const unauthorized = await handler(new Request("https://function.invalid/api/v1/crawl", { method: "POST" }));
  assert.equal(unauthorized.status, 401);
  const disabled = await handler(new Request("https://function.invalid/api/v1/crawl", {
    method: "POST",
    headers: { authorization: "Bearer test-only-token" },
    body: JSON.stringify({ url: rootUrl }),
  }));
  assert.equal(disabled.status, 503);
  assert.equal(dispatched, 0);
});

test("Neon Function checks bearer auth before dispatch and caps request bodies", async () => {
  let dispatched = 0;
  const handler = createNeonFunctionHandler({
    apiToken: "test-only-token",
    enabled: true,
    dispatch: async () => {
      dispatched += 1;
      return Response.json({ ok: true });
    },
    maxRequestBytes: 32,
  });
  const denied = await handler(new Request("https://function.invalid/api/v1/crawl", {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-length": "1" },
    body: "{}",
  }));
  assert.equal(denied.status, 401);
  const oversized = await handler(new Request("https://function.invalid/api/v1/crawl", {
    method: "POST",
    headers: { authorization: "Bearer test-only-token" },
    body: JSON.stringify({ url: rootUrl, padding: "x".repeat(100) }),
  }));
  assert.equal(oversized.status, 413);
  assert.equal(dispatched, 0);
});

test("Neon Object Storage uses private S3 commands and refuses unsafe keys or oversized objects", async () => {
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      commands.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "GetObjectCommand") {
        return { Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) }, ContentLength: 3 };
      }
      return {};
    },
  };
  const storage = new NeonObjectStorage(client, "private-scribe");
  await storage.put("snapshots/s1/bundle.zip", new Uint8Array([1, 2, 3]), "application/zip");
  assert.equal(await storage.get("snapshots/s1/bundle.zip").then((bytes) => bytes?.byteLength), 3);
  assert.equal(commands[0].name, "PutObjectCommand");
  assert.equal(commands[0].input.Bucket, "private-scribe");
  assert.equal(Object.hasOwn(commands[0].input, "ACL"), false);
  await assert.rejects(storage.put("../public.zip", new Uint8Array([1]), "application/zip"), /key|path/i);
  await assert.rejects(storage.put("huge.zip", new Uint8Array(8 * 1024 * 1024 + 1), "application/zip"), /size|byte limit/i);
});
