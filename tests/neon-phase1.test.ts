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
import { createNeonS3Client, NeonObjectStorage } from "../src/phase1/neon-storage.ts";
import {
  createScribePhase1Dispatcher,
  createScribePhase1Handler,
  createRuntimeSafetyProbe,
  createScribePhase1Probes,
  consumeProbeBudget,
} from "../functions/scribephase1/index.ts";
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

test("guarded HTTP allows a stricter per-probe response cap", async () => {
  let maxBytes = 0;
  const transport: GuardedHttpTransport = {
    resolve: async () => ["8.8.8.8"],
    request: async (_url, options) => {
      maxBytes = options.maxBytes;
      return response(rootUrl, "# docs");
    },
  };
  const boundedProvider = new GuardedHttpProvider({
    transport,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: { consumeOnce: async () => {} },
    maxResponseBytes: 64 * 1024,
  });
  await acquirePages(boundedProvider, rootUrl, 1, { maxPolls: 1 });
  assert.equal(maxBytes, 64 * 1024);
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

test("robots policy is fetched from the fixed origin and disallowed documents are never requested", async () => {
  const requests: string[] = [];
  let reserved = 0;
  const nullCharacter = String.fromCharCode(0);
  const { transport } = transportFor(async (url) => {
    requests.push(url.href);
    if (url.href === "https://opencode.ai/robots.txt") {
      return response(
        url.href,
        `User-agent: * # inline comment\nDisallow: /docs/private/ # private\nDisallow: /docs/${nullCharacter}secret\nDisallow: /docs/exact$\n`,
        "text/plain",
      );
    }
    return response(
      url.href,
      `<h1>Docs</h1><a href="${rootUrl}private/secret/">secret</a><a href="${rootUrl}visible-secret/">visible</a><a href="${rootUrl}exact">exact</a><a href="${rootUrl}exact/child">child</a>`,
      "text/html",
    );
  });
  const provider = new GuardedHttpProvider({
    transport,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: { consumeOnce: async () => {} },
    respectRobots: true,
    reserveHttpsRequest: async () => { reserved += 1; },
  });
  const result = await acquirePages(provider, rootUrl, 5, { maxPolls: 1 });
  assert.deepEqual(requests, [
    "https://opencode.ai/robots.txt",
    rootUrl,
    `${rootUrl}visible-secret/`,
    `${rootUrl}exact/child`,
  ]);
  assert.equal(reserved, requests.length);
  assert.equal(result.pages.length, 3);
  assert.equal(result.pages[0].sourceUrl, rootUrl);
  assert.equal(result.pages[1].sourceUrl, `${rootUrl}visible-secret/`);
  assert.equal(result.pages[2].sourceUrl, `${rootUrl}exact/child`);
});

test("HTTPS budget reservation failure prevents the next DNS lookup and HTTP request", async () => {
  let reservations = 0;
  const network: string[] = [];
  const transport: GuardedHttpTransport = {
    resolve: async (hostname) => {
      network.push(`DNS:${hostname}`);
      return ["8.8.8.8"];
    },
    request: async (url) => {
      network.push(`HTTPS:${url.href}`);
      return response(url.href, "User-agent: *\n", "text/plain");
    },
  };
  const provider = new GuardedHttpProvider({
    transport,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: { consumeOnce: async () => {} },
    respectRobots: true,
    reserveHttpsRequest: async () => {
      reservations += 1;
      if (reservations === 2) throw new Error("runtime HTTPS budget exhausted");
    },
  });
  await assert.rejects(acquirePages(provider, rootUrl, 5, { maxPolls: 1 }), /budget reservation failed/i);
  assert.equal(reservations, 2);
  assert.deepEqual(network, ["DNS:opencode.ai", "HTTPS:https://opencode.ai/robots.txt"]);
});

test("partial-content responses are recorded as failed, not complete pages", async () => {
  const { transport } = transportFor(async (url) => response(url.href, "# Partial", undefined, {
    status: 206,
    headers: { "content-type": "text/markdown", "content-range": "bytes 0-8/100" },
  }));
  const { provider } = authorizedProvider(transport);
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.equal(result.pages.length, 0);
  assert.match(result.failures[0]?.reason ?? "", /partial|206|unexpected status/i);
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
  await assert.rejects(
    acquirePages(stalledProvider, rootUrl, 20, { maxPolls: 1 }),
    /job.*deadline/i,
  );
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
  await assert.rejects(
    acquirePages(provider, rootUrl, 20, { maxPolls: 1 }),
    /job.*deadline/i,
  );
});

test("job deadline fails instead of completing when its final page reaches the limit", async () => {
  const stalledRequest: GuardedHttpTransport = {
    resolve: async () => ["8.8.8.8"],
    request: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  };
  const provider = new GuardedHttpProvider({
    transport: stalledRequest,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: { consumeOnce: async () => {} },
    jobTimeoutMs: 30,
  });
  await assert.rejects(
    acquirePages(provider, rootUrl, 1, { maxPolls: 1 }),
    /job.*deadline/i,
  );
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

test("provider binds approval and crawl to an immutable validated request snapshot", async () => {
  const mutableRequest = {
    ...crawlRequest,
    options: { ...crawlRequest.options, includePatterns: [...crawlRequest.options.includePatterns] },
    formats: [...crawlRequest.formats] as ["markdown"],
    crawlPurposes: [...crawlRequest.crawlPurposes] as ["search"],
  };
  let approvedScope: { sourceUrl: string; pageLimit: number; depth: number } | undefined;
  const { transport, calls } = transportFor(async (url) => response(url.href, "# Docs"));
  const provider = new GuardedHttpProvider({
    transport,
    preflight: enabledForOfflineTests,
    runtimeSafetyVerified: true,
    consumeOnce: {
      consumeOnce: async (scope) => {
        approvedScope = scope;
        mutableRequest.url = "https://outside.example/private/";
        mutableRequest.limit = 1;
        mutableRequest.depth = 1;
      },
    },
    jobTimeoutMs: 2_000,
  });
  const jobId = await provider.submit(mutableRequest);
  const result = await provider.page(jobId);
  assert.deepEqual(approvedScope, { sourceUrl: rootUrl, pageLimit: 20, depth: 2 });
  assert.equal(calls[0].url, rootUrl);
  assert.equal(result.records.length, 1);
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

test("Markdown link scanning excludes images and remains safe on unmatched brackets", () => {
  const markdown = `![image](${rootUrl}image.png) [guide](${rootUrl}guide/)`;
  assert.deepEqual(
    extractPageLinks(markdown, rootUrl, rootUrl, "text/markdown"),
    [`${rootUrl}guide/`],
  );
  assert.equal(sanitizeFetchedMarkdown(markdown).includes("javascript:"), false);
  assert.throws(() => sanitizeFetchedMarkdown("[".repeat(20_000)), /nesting.*limit/i);
});

test("Markdown sanitizer rejects unsafe schemes in nested, malformed, and angle-bracket links", () => {
  const maliciousMarkdown = [
    "[![alt](https://example.com/a.png)](javascript:alert(1))",
    "[broken](unfinished [safe](javascript:alert(1))",
    "[label](< javascript:alert(1)>)",
  ];
  for (const markdown of maliciousMarkdown) {
    assert.doesNotMatch(sanitizeFetchedMarkdown(markdown), /javascript:/i);
  }

  const convertedHtml = convertHtmlToMarkdown(
    '<a href="javascript:alert(1)"><img alt="alt" src="https://example.com/a.png"></a>',
  );
  assert.doesNotMatch(convertedHtml, /javascript:/i);
});

test("Markdown sanitizer resumes after invalid links and catches escaped or entity-encoded schemes", () => {
  const malformedLinks = [
    '[a](https://example.com "[xss](javascript:alert(1))',
    '[a](https://example.com "[xss](javascript:alert(1))" extra)',
    '[a](https://example.com "title\n\n[xss](javascript:alert(1))\n")',
  ];
  for (const markdown of malformedLinks) {
    assert.doesNotMatch(sanitizeFetchedMarkdown(markdown), /javascript:/i);
  }

  const encodedSchemes = [
    "[x](javascript\\:alert(1))",
    "[x](javascript&#58;alert(1))",
    "[x](&#106;avascript:alert(1))",
    "[x](java&#10;script:alert(1))",
  ];
  for (const markdown of encodedSchemes) {
    assert.equal(sanitizeFetchedMarkdown(markdown), "x");
  }
});

test("Markdown sanitizer preserves the syntax of ordinary links", () => {
  assert.equal(
    sanitizeFetchedMarkdown('[label](https://example.com "title")'),
    '[label](https://example.com "title")',
  );
});

test("Markdown sanitizer detects unsafe destinations containing square brackets", () => {
  const bracketedDestinations = [
    "[click](javascript:alert([1]))",
    "[click](<javascript:alert([1])>)",
  ];
  for (const markdown of bracketedDestinations) {
    assert.doesNotMatch(sanitizeFetchedMarkdown(markdown), /javascript:/i);
  }
  assert.equal(
    sanitizeFetchedMarkdown("[safe](https://example.com/a[b])"),
    "[safe](https://example.com/a[b])",
  );
  assert.equal(
    sanitizeFetchedMarkdown("[safe](<https://example.com/a[b]>)"),
    "[safe](<https://example.com/a[b]>)",
  );

  const convertedHtml = convertHtmlToMarkdown(
    '<a href="javascript:alert([1])">click</a>',
  );
  assert.doesNotMatch(convertedHtml, /javascript:/i);
});

test("Markdown sanitizer scans inside accepted candidates for nested unsafe links", () => {
  const nestedCandidates = [
    '[outer [inner](https://example.com)](https://example.com "[xss](javascript:alert(1))")',
    "[a](https://example.com ([xss](javascript:alert(1))))",
  ];
  for (const markdown of nestedCandidates) {
    assert.doesNotMatch(sanitizeFetchedMarkdown(markdown), /javascript:/i);
  }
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
  await approval.consumeOnce({ sourceUrl: rootUrl, pageLimit: 20, depth: 2 });
  assert.match(calls[0].sql, /UPDATE[\s\S]*consumed_at IS NULL[\s\S]*expires_at > now\(\)[\s\S]*RETURNING/i);
  assert.equal(calls[0].values[0], createHash("sha256").update(token).digest("hex"));
  assert.equal(JSON.stringify(calls[0].values).includes(token), false);
  assert.equal(calls[0].values[1], rootUrl);

  const unavailable: SqlExecutor = { query: async () => ({ rows: [], rowCount: 0 }) };
  await assert.rejects(
    new PostgresConsumeOnceAuthorization(unavailable, token, { sourceUrl: rootUrl, pageLimit: 20, depth: 2 })
      .consumeOnce({ sourceUrl: rootUrl, pageLimit: 20, depth: 2 }),
    /already|expired|unavailable|approval/i,
  );
});

test("PostgreSQL approval rejects a submitted crawl broader than its approved scope", async () => {
  let queries = 0;
  const db: SqlExecutor = {
    query: async () => {
      queries += 1;
      return { rows: [{ approval_id: "approval-1" }], rowCount: 1 };
    },
  };
  const approval = new PostgresConsumeOnceAuthorization(db, "offline-test-approval-token", {
    sourceUrl: rootUrl,
    pageLimit: 1,
    depth: 1,
  });
  await assert.rejects(
    approval.consumeOnce({ sourceUrl: rootUrl, pageLimit: 20, depth: 2 }),
    /approved|scope|limit/i,
  );
  assert.equal(queries, 0);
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
  assert.match(schema, /'runtime_https', 0, 10/);
  assert.match(schema, /'object_puts', 0, 20/);
  assert.match(schema, /'object_gets', 0, 30/);
  assert.match(schema, /'db_test_rows', 0, 100/);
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

test("Neon Function authenticates configured routes and never dispatches unconfigured crawl routes", async () => {
  const dispatched: string[] = [];
  const handler = createNeonFunctionHandler({
    apiToken: "test-only-token",
    enabled: true,
    routes: [
      { method: "GET", path: "/health" },
      { method: "POST", path: "/probe/runtime" },
    ],
    dispatch: async (request) => {
      dispatched.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json({ ok: true });
    },
  });

  for (const [method, path] of [
    ["GET", "/health"],
    ["POST", "/probe/runtime"],
  ]) {
    const response = await handler(new Request(`https://function.invalid${path}`, { method }));
    assert.equal(response.status, 401, `${method} ${path} must require a bearer token`);
  }

  const health = await handler(new Request("https://function.invalid/health", {
    headers: { authorization: "Bearer test-only-token" },
  }));
  assert.equal(health.status, 200);
  const runtimeProbe = await handler(new Request("https://function.invalid/probe/runtime", {
    method: "POST",
    headers: { authorization: "Bearer test-only-token" },
    body: "{}",
  }));
  assert.equal(runtimeProbe.status, 200);
  const crawl = await handler(new Request("https://function.invalid/api/v1/crawl", {
    method: "POST",
    headers: { authorization: "Bearer test-only-token" },
    body: JSON.stringify({ url: rootUrl }),
  }));
  assert.equal(crawl.status, 404);
  assert.deepEqual(dispatched, ["GET /health", "POST /probe/runtime"]);
});

test("Scribe Function entrypoint protects every fixed route and excludes crawl", async () => {
  const probeToken = "a".repeat(32);
  const handler = createScribePhase1Handler(probeToken, async (request) =>
    Response.json({ route: new URL(request.url).pathname }),
  );
  const routes: Array<[string, string]> = [
    ["GET", "/health"],
    ["POST", "/probe/runtime"],
    ["POST", "/probe/postgres"],
    ["POST", "/probe/storage"],
    ["POST", "/probe/fixture"],
    ["GET", "/artifact/fixture.zip"],
    ["POST", "/pilot/opencode/acquire"],
    ["GET", "/pilot/opencode/bundle.zip"],
    ["POST", "/pilot/opencode/github/acquire"],
    ["GET", "/pilot/opencode/github/bundle.zip"],
  ];

  for (const [method, path] of routes) {
    const denied = await handler(new Request(`https://function.invalid${path}`, { method }));
    assert.equal(denied.status, 401, `${method} ${path} must require bearer authentication`);
    const authorized = await handler(new Request(`https://function.invalid${path}`, {
      method,
      headers: { authorization: `Bearer ${probeToken}` },
      ...(method === "POST" ? { body: "{}" } : {}),
    }));
    assert.equal(authorized.status, 200, `${method} ${path} must be dispatchable`);
  }

  const crawl = await handler(new Request("https://function.invalid/api/v1/crawl", {
    method: "POST",
    headers: { authorization: `Bearer ${probeToken}` },
    body: JSON.stringify({ url: rootUrl }),
  }));
  assert.equal(crawl.status, 404);
});

test("Scribe Function rejects a probe token shorter than 32 bytes", async () => {
  let dispatched = 0;
  const handler = createScribePhase1Handler("short-token", async () => {
    dispatched += 1;
    return Response.json({ ok: true });
  });
  const response = await handler(new Request("https://function.invalid/health", {
    headers: { authorization: "Bearer short-token" },
  }));
  assert.equal(response.status, 503);
  assert.equal(dispatched, 0);
});

test("Scribe probe dispatcher uses fixed probes and serves only the fixed fixture artifact", async () => {
  const calls: string[] = [];
  const dispatcher = createScribePhase1Dispatcher({
    runtime: async () => { calls.push("runtime"); return { ok: true }; },
    postgres: async () => { calls.push("postgres"); return { ok: true }; },
    storage: async () => { calls.push("storage"); return { ok: true }; },
    fixture: async () => { calls.push("fixture"); return { ok: true }; },
    downloadFixture: async () => { calls.push("download"); return new Uint8Array([1, 2, 3]); },
  });
  const routes: Array<[string, string]> = [
    ["POST", "/probe/runtime"],
    ["POST", "/probe/postgres"],
    ["POST", "/probe/storage"],
    ["POST", "/probe/fixture"],
  ];
  for (const [method, path] of routes) {
    const response = await dispatcher(new Request(`https://function.invalid${path}`, {
      method,
      body: JSON.stringify({ url: "http://127.0.0.1", sql: "DROP TABLE x", key: "../x" }),
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }
  const download = await dispatcher(new Request("https://function.invalid/artifact/fixture.zip"));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/zip");
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.deepEqual(calls, ["runtime", "postgres", "storage", "fixture", "download"]);

  const missing = createScribePhase1Dispatcher({
    runtime: async () => ({}),
    postgres: async () => ({}),
    storage: async () => ({}),
    fixture: async () => ({}),
    downloadFixture: async () => null,
  });
  assert.equal((await missing(new Request("https://function.invalid/artifact/fixture.zip"))).status, 404);
});

test("Web acquisition remains disabled while fixed GitHub routes require auth and serve only completed ZIPs", async () => {
  const calls: string[] = [];
  const artifact = new Uint8Array([7, 8, 9]);
  const dispatcher = createScribePhase1Dispatcher({
    runtime: async () => ({}),
    postgres: async () => ({}),
    storage: async () => ({}),
    fixture: async () => ({}),
    downloadFixture: async () => null,
    githubAcquisition: {
      acquire: async (token: string) => {
        calls.push(`acquire:${token}`);
        return { status: "complete", job_id: "phase1e-opencode-github" };
      },
      getCompletedArtifact: async () => {
        calls.push("artifact");
        return artifact;
      },
    },
  });
  const invalidBody = await dispatcher(new Request("https://function.invalid/pilot/opencode/acquire", {
    method: "POST",
    headers: { "x-scribe-github-authorization": "owner-approved-token" },
    body: JSON.stringify({ url: rootUrl, pageLimit: 20 }),
  }));
  assert.equal(invalidBody.status, 410);
  assert.deepEqual(calls, []);

  const githubInvalidBody = await dispatcher(new Request("https://function.invalid/pilot/opencode/github/acquire", {
    method: "POST",
    headers: { "x-scribe-github-authorization": "owner-approved-token" },
    body: JSON.stringify({ repository: "attacker/repo", commit: "main" }),
  }));
  assert.equal(githubInvalidBody.status, 400);
  assert.deepEqual(calls, []);

  const noApproval = await dispatcher(new Request("https://function.invalid/pilot/opencode/github/acquire", {
    method: "POST",
  }));
  assert.equal(noApproval.status, 401);

  const acquired = await dispatcher(new Request("https://function.invalid/pilot/opencode/github/acquire", {
    method: "POST",
    headers: { "x-scribe-github-authorization": "owner-approved-token" },
  }));
  assert.equal(acquired.status, 200);
  assert.deepEqual(await acquired.json(), { status: "complete", job_id: "phase1e-opencode-github" });
  assert.deepEqual(calls, ["acquire:owner-approved-token"]);

  const probeToken = "p".repeat(32);
  const handler = createScribePhase1Handler(probeToken, dispatcher);
  const unauthenticated = await handler(new Request("https://function.invalid/pilot/opencode/github/bundle.zip"));
  assert.equal(unauthenticated.status, 401);
  const authenticated = await handler(new Request("https://function.invalid/pilot/opencode/github/bundle.zip", {
    headers: { authorization: `Bearer ${probeToken}` },
  }));
  assert.equal(authenticated.status, 200);
  assert.equal(authenticated.headers.get("cache-control"), "no-store");

  const download = await dispatcher(new Request("https://function.invalid/pilot/opencode/github/bundle.zip"));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/zip");
  assert.equal(download.headers.get("content-disposition"), 'attachment; filename="scribe-opencode-github-phase1e.zip"');
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), artifact);

  const unavailable = createScribePhase1Dispatcher({
    runtime: async () => ({}),
    postgres: async () => ({}),
    storage: async () => ({}),
    fixture: async () => ({}),
    downloadFixture: async () => null,
    githubAcquisition: {
      acquire: async () => ({ status: "failed" }),
      getCompletedArtifact: async () => null,
    },
  });
  const denied = await unavailable(new Request("https://function.invalid/pilot/opencode/github/bundle.zip"));
  assert.equal(denied.status, 404);
  assert.equal((await unavailable(new Request("https://function.invalid/pilot/opencode/acquire", {
    method: "POST",
  }))).status, 410);
});

test("runtime safety probe pins one fixed public HTTPS request and rejects unsafe DNS before connect", async () => {
  const calls: Array<{ url: string; pinnedAddress: string; maxBytes: number }> = [];
  const transport: GuardedHttpTransport = {
    resolve: async (hostname) => {
      assert.equal(hostname, "example.com");
      return ["93.184.216.34"];
    },
    request: async (url, options) => {
      calls.push({ url: url.href, pinnedAddress: options.pinnedAddress, maxBytes: options.maxBytes });
      return response(url.href, "ok", undefined, { remoteAddress: options.pinnedAddress });
    },
  };
  const result = await createRuntimeSafetyProbe(transport)();
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{
    url: "https://example.com/",
    pinnedAddress: "93.184.216.34",
    maxBytes: 64 * 1024,
  }]);

  let unsafeRequests = 0;
  const unsafeTransport: GuardedHttpTransport = {
    resolve: async () => ["93.184.216.34", "127.0.0.1"],
    request: async () => { unsafeRequests += 1; return response("https://example.com/", "no"); },
  };
  await assert.rejects(createRuntimeSafetyProbe(unsafeTransport)(), /unsafe|reserved|invalid/i);
  assert.equal(unsafeRequests, 0);
});

test("runtime safety probe consumes persistent request budget before DNS or network", async () => {
  let networkCalls = 0;
  const db: SqlExecutor = {
    query: async () => ({ rows: [], rowCount: 0 }),
  };
  const transport: GuardedHttpTransport = {
    resolve: async () => { networkCalls += 1; return ["93.184.216.34"]; },
    request: async () => { networkCalls += 1; return response("https://example.com/", "no"); },
  };
  const probe = createRuntimeSafetyProbe(transport, 100, () =>
    consumeProbeBudget(db, "runtime_https", 1));
  await assert.rejects(probe(), /budget|limit/i);
  assert.equal(networkCalls, 0);
});

test("runtime safety probe deadline covers a stalled DNS lookup", async () => {
  const transport: GuardedHttpTransport = {
    resolve: async () => new Promise<readonly string[]>(() => {}),
    request: async () => response("https://example.com/", "no"),
  };
  await assert.rejects(createRuntimeSafetyProbe(transport, 25)(), /deadline/i);
});

test("default Neon probes fail closed when database and Object Storage bindings are absent", async () => {
  const probes = createScribePhase1Probes({});
  await assert.rejects(probes.postgres(), /DATABASE_URL|PostgreSQL/i);
  await assert.rejects(probes.storage(), /Object Storage|configuration/i);
  await assert.rejects(probes.fixture(), /Object Storage|configuration/i);
  await assert.rejects(probes.downloadFixture(), /Object Storage|configuration/i);
});

test("Neon Object Storage uses private S3 commands and refuses unsafe keys or oversized objects", async () => {
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      commands.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "GetObjectCommand") {
        return {
          Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) },
          ContentLength: 3,
          Metadata: { sha256: createHash("sha256").update(new Uint8Array([1, 2, 3])).digest("hex") },
        };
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

  const missingDigestStorage = new NeonObjectStorage({
    send: async () => ({
      Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) },
      ContentLength: 3,
    }),
  }, "private-scribe");
  await assert.rejects(missingDigestStorage.get("snapshots/s1/bundle.zip"), /SHA-256|digest/i);
  assert.throws(() => createNeonS3Client({
    AWS_ENDPOINT_URL_S3: "https://storage.example/prefix",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "offline-test",
    AWS_SECRET_ACCESS_KEY: "offline-test",
  }), /origin|path/i);

  let bodyDestroyed = false;
  const invalidMetadataStorage = new NeonObjectStorage({
    send: async () => ({
      Body: {
        transformToByteArray: async () => new Uint8Array(),
        destroy: () => { bodyDestroyed = true; },
      },
      ContentLength: Number.MAX_SAFE_INTEGER,
    }),
  }, "private-scribe");
  await assert.rejects(invalidMetadataStorage.get("snapshots/s1/bundle.zip"), /metadata|byte limit/i);
  assert.equal(bodyDestroyed, true);
});

test("PostgreSQL job repository rejects unsafe artifact keys and supports explicit stale recovery", async () => {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: SqlExecutor = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      return { rows: [{ job_id: "job-1" }], rowCount: 1 };
    },
  };
  const jobs = new PostgresJobRepository(db);
  await assert.rejects(jobs.markComplete("job-1", "../bundle.zip", "a".repeat(64)), /artifact|key|path/i);
  assert.equal(calls.length, 0);
  await jobs.failStaleJobs(new Date("2026-11-28T00:00:00.000Z"));
  assert.match(calls[0].sql, /status IN \('queued', 'running'\)[\s\S]*updated_at < \$1/i);
});

test("Neon Function cancels and rejects a stalled authenticated request body", async () => {
  const handler = createNeonFunctionHandler({
    apiToken: "test-only-token",
    enabled: true,
    requestBodyTimeoutMs: 30,
    dispatch: async () => Response.json({ ok: true }),
  });
  const request = new Request("https://function.invalid/api/v1/crawl", {
    method: "POST",
    headers: { authorization: "Bearer test-only-token" },
    body: new ReadableStream<Uint8Array>({
      start() {},
      cancel() {},
    }),
    duplex: "half",
  } as RequestInit);
  const result = await Promise.race([
    handler(request),
    new Promise<Response | null>((resolve) => setTimeout(() => resolve(null), 150)),
  ]);
  assert.ok(result, "handler should not wait indefinitely for an authenticated request body");
  assert.equal(result.status, 408);
});

test("runtime probe reports fixed failure stages without leaking underlying error data", async () => {
  const stages: string[] = [];
  const failing: GuardedHttpTransport = {
    resolve: async () => { throw new Error("secret-like-untrusted-error"); },
    request: async () => { throw new Error("unexpected request"); },
  };
  const dispatcher = createScribePhase1Dispatcher({
    runtime: createRuntimeSafetyProbe(failing, 100, async () => {}, (stage) => stages.push(stage)),
    postgres: async () => ({}),
    storage: async () => ({}),
    fixture: async () => ({}),
    downloadFixture: async () => null,
  });
  const result = await dispatcher(new Request("https://function.invalid/probe/runtime", { method: "POST" }));
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: "Probe failed", stage: "dns", code: "failed" });
  assert.deepEqual(stages, ["budget", "dns"]);
});

test("runtime probe rejects unexpected HTTP status and TLS/peer failure independently", async () => {
  for (const [overrides, stage, code] of [
    [{ tlsAuthorized: false }, "tls_verification", "tls_unauthorized"],
    [{ remoteAddress: "1.1.1.1" }, "peer_verification", "peer_mismatch"],
    [{ status: 302 }, "http_status", "unexpected_http_status"],
    [{ status: 206 }, "http_status", "unexpected_http_status"],
  ] as const) {
    const transport: GuardedHttpTransport = {
      resolve: async () => ["8.8.8.8"],
      request: async () => response("https://example.com/", "ok", undefined, overrides),
    };
    await assert.rejects(createRuntimeSafetyProbe(transport)(), (error: unknown) =>
      error instanceof Error && "stage" in error && error.stage === stage &&
      "code" in error && error.code === code);
  }
});
