import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildBundle, verifyBundle, type BundleInput } from "../src/phase1/bundle.ts";
import { acquirePages, collectCrawl, type CrawlProvider, type CrawlRecord } from "../src/phase1/crawl.ts";
import { createDownloadHandler, type DownloadEnv } from "../src/phase1/download.ts";
import { CloudflareBrowserRunProvider } from "../src/phase1/cloudflare-provider.ts";
import { FixtureProvider } from "../src/phase1/fixture-provider.ts";
import { createStoredZip, readStoredZip } from "../src/phase1/zip.ts";
import { normalizeMarkdown, validateScopedUrl } from "../src/phase1/url.ts";
import { utf8ByteLength } from "../src/phase1/limits.ts";

const rootUrl = "https://opencode.ai/docs/";
const page = (url: string, markdown = "# Docs\n") => ({
  url,
  status: "completed",
  outcome: "success",
  markdown,
  metadata: { url, status: 200 },
}) satisfies CrawlRecord;

const input: BundleInput = {
  sourceUrl: rootUrl,
  scope: `${rootUrl}**`,
  createdAt: "2026-11-29T00:00:00.000Z",
  provider: "fixture",
  snapshotIdentity: "fixture-snapshot-001",
  pageLimit: 20,
  records: [{ sourceUrl: rootUrl, finalUrl: rootUrl, markdown: "# Docs\n" }],
  warnings: [],
  coverage: {
    status: "complete_within_declared_scope",
    limitHit: false,
    duplicateCount: 0,
    rejectedCount: 0,
    providerReportedCount: 1,
    receivedCount: 1,
    successfulCount: 1,
    failedCount: 0,
    omittedCount: 0,
    totalsConsistent: true,
    unresolvedCount: 0,
    paginationComplete: true,
    paginationState: "complete",
    explanation: "All provider-reported records completed within the declared scope.",
  },
};

test("scope validation permits only HTTPS URLs within the declared path subtree", () => {
  assert.equal(validateScopedUrl(rootUrl, rootUrl), true);
  assert.equal(validateScopedUrl(rootUrl, "https://opencode.ai/docs/guide/"), true);
  assert.equal(validateScopedUrl(rootUrl, "https://opencode.ai/docs-evil/"), false);
  assert.equal(validateScopedUrl(rootUrl, "https://other.opencode.ai/docs/"), false);
  assert.equal(validateScopedUrl(rootUrl, "http://opencode.ai/docs/"), false);
  assert.equal(validateScopedUrl(rootUrl, "https://user:pass@opencode.ai/docs/"), false);
  assert.equal(validateScopedUrl(rootUrl, "https://opencode.ai:8443/docs/"), false);
  assert.equal(validateScopedUrl("https://other.example/docs/", "https://other.example/docs/"), false);
});

test("Markdown normalization emits UTF-8-compatible LF text without altering code", () => {
  assert.equal(normalizeMarkdown("# Title\r\n\r\n```ts\r\nconst x = 1;  \r\n```\r\n"), "# Title\n\n```ts\nconst x = 1;  \n```\n");
});

test("UTF-8 byte counting matches TextEncoder for multibyte and surrogate input", () => {
  const sample = "文書🙂\ud800";
  assert.equal(utf8ByteLength(sample), new TextEncoder().encode(sample).byteLength);
});

test("acquisition rejects out-of-scope records and deduplicates normalized page identities", async () => {
  const provider: CrawlProvider = {
    submit: async () => "fixture-job",
    poll: async () => ({ status: "completed" }),
    page: async () => ({
      records: [
        page(rootUrl),
        page(rootUrl),
        page("https://outside.example/docs/"),
      ],
    }),
  };
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 2, sleep: async () => {} });
  assert.equal(result.pages.length, 1);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.duplicateCount, 1);
  assert.equal(result.coverage.rejectedCount, 1);
  assert.equal(result.coverage.receivedCount, 3);
  assert.equal(result.coverage.successfulCount, 1);
  assert.equal(result.coverage.failedCount, 0);
});

test("acquisition rejects an invalid root before submitting a provider job", async () => {
  let submissions = 0;
  const provider: CrawlProvider = {
    submit: async () => { submissions += 1; return "job"; },
    poll: async () => ({ status: "completed" }),
    page: async () => ({ records: [] }),
  };
  await assert.rejects(acquirePages(provider, "https://other.example/docs/", 20, { maxPolls: 1 }), /root url/i);
  assert.equal(submissions, 0);
});

test("acquisition follows a valid cursor and stops at the declared page ceiling", async () => {
  const provider = new FixtureProvider([
    { records: [page(rootUrl)], cursor: 10, total: 2 },
    { records: [page(`${rootUrl}guide/`)], total: 2 },
  ]);
  const result = await acquirePages(provider, rootUrl, 2, { maxPolls: 1 });
  assert.equal(result.pages.length, 2);
  assert.equal(result.coverage.paginationComplete, true);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.limitHit, true);
});

test("Provider total 10 with two records and no cursor is never complete", async () => {
  const provider: CrawlProvider = {
    submit: async () => "reported-ten",
    poll: async () => ({ status: "completed", total: 10 }),
    page: async () => ({ records: [page(rootUrl), page(`${rootUrl}guide/`)], total: 10 }),
  };
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.providerReportedCount, 10);
  assert.equal(result.coverage.receivedCount, 2);
  assert.equal(result.coverage.successfulCount, 2);
  assert.equal(result.coverage.totalsConsistent, false);
});

test("inconsistent provider totals and completed counts make coverage partial", async () => {
  const provider: CrawlProvider = {
    submit: async () => "inconsistent-totals",
    poll: async () => ({ status: "completed", total: 3, finished: 2 }),
    page: async () => ({ records: [page(rootUrl), page(`${rootUrl}guide/`)], total: 2, finished: 2 }),
  };
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.totalsConsistent, false);
});

test("failed pages and reaching the page limit never report full coverage", async () => {
  const failed = await collectCrawl([page(rootUrl, ""), {
    ...page(`${rootUrl}reference/`),
    status: "errored",
    outcome: "page_error",
  }], { rootUrl, pageLimit: 20, paginationComplete: true });
  assert.equal(failed.coverage.status, "partial");
  assert.equal(failed.failures.length, 1);
  assert.equal(failed.coverage.receivedCount, 2);
  assert.equal(failed.coverage.successfulCount, 1);
  assert.equal(failed.coverage.failedCount, 1);

  const capped = await collectCrawl([page(rootUrl), page(`${rootUrl}guide/`)], {
    rootUrl, pageLimit: 2, paginationComplete: false, limitHit: true,
  });
  assert.equal(capped.coverage.status, "partial");
  assert.equal(capped.coverage.limitHit, true);
});

test("collectCrawl without provider count evidence cannot assert complete coverage", async () => {
  const result = await collectCrawl([page(rootUrl)], {
    rootUrl,
    pageLimit: 20,
    paginationComplete: true,
  });
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.providerReportedCount, null);
});

test("bounded job polling times out and pagination loops are rejected", async () => {
  const stuck: CrawlProvider = {
    submit: async () => "stuck",
    poll: async () => ({ status: "running" }),
    page: async () => ({ records: [] }),
  };
  await assert.rejects(acquirePages(stuck, rootUrl, 20, { maxPolls: 2, sleep: async () => {} }), /timed out/i);

  const looping: CrawlProvider = {
    submit: async () => "loop",
    poll: async () => ({ status: "completed" }),
    page: async () => ({ records: [page(rootUrl)], cursor: 10 }),
  };
  await assert.rejects(acquirePages(looping, rootUrl, 20, { maxPolls: 2 }), /pagination/i);
});

test("malformed provider responses fail closed", async () => {
  const invalid = {
    submit: async () => "",
    poll: async () => ({ status: "completed" }),
    page: async () => ({ records: [] }),
  } as CrawlProvider;
  await assert.rejects(acquirePages(invalid, rootUrl, 20, { maxPolls: 1 }), /job id/i);
});

test("fixture provider pages are bounded and request excludes external links and subdomains", async () => {
  const fixture = JSON.parse(await (await import("node:fs/promises")).readFile("fixtures/crawl-pages.json", "utf8"));
  const provider = new FixtureProvider([{ records: fixture }]);
  const result = await acquirePages(provider, rootUrl, 20, { maxPolls: 1 });
  assert.equal(provider.submitted.length, 1);
  assert.equal(provider.submitted[0].render, false);
  assert.equal(provider.submitted[0].limit, 20);
  assert.equal(provider.submitted[0].options.includeExternalLinks, false);
  assert.equal(provider.submitted[0].options.includeSubdomains, false);
  assert.deepEqual(provider.submitted[0].crawlPurposes, ["search"]);
  assert.equal(provider.submitted[0].contentUse, "reference");
  assert.equal(result.pages.length, 2);
  assert.equal(result.coverage.status, "complete_within_declared_scope");
});

test("Cloudflare Browser Run uses documented browser-run endpoint and submits at most once", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const provider = new CloudflareBrowserRunProvider("account", "secret", async (input, init) => {
    calls.push({ url: String(input), init });
    return Response.json({ success: true, result: "job-123" });
  }, { liveEnabled: true, planVerified: true, budgetVerified: true, networkSafetyVerified: true }, {
    consumeOnce: async () => {},
  });
  const request = {
    url: rootUrl,
    limit: 20,
    depth: 2,
    render: false,
    formats: ["markdown"],
    source: "links",
    crawlPurposes: ["search"],
    contentUse: "reference",
    options: { includeExternalLinks: false, includeSubdomains: false, includePatterns: ["https://opencode.ai/docs/**"] },
  } as const;
  assert.equal(await provider.submit(request), "job-123");
  assert.equal(new URL(calls[0].url).pathname, "/client/v4/accounts/account/browser-run/crawl");
  const submitted = JSON.parse(String(calls[0].init?.body));
  assert.equal(submitted.render, false);
  assert.deepEqual(submitted.crawlPurposes, ["search"]);
  assert.equal(submitted.contentUse, "reference");
  await assert.rejects(provider.submit(request), /one live crawl/i);
  assert.equal(calls.length, 1);
});

test("Cloudflare Browser Run refuses submission when live preflight is incomplete", async () => {
  let calls = 0;
  const provider = new CloudflareBrowserRunProvider("account", "secret", async () => {
    calls += 1;
    return Response.json({ success: true, result: "unexpected" });
  });
  await assert.rejects(provider.submit({
    url: rootUrl,
    limit: 20,
    depth: 2,
    render: false,
    formats: ["markdown"],
    source: "links",
    crawlPurposes: ["search"],
    contentUse: "reference",
    options: { includeExternalLinks: false, includeSubdomains: false, includePatterns: ["https://opencode.ai/docs/**"] },
  }), /preflight/i);
  assert.equal(calls, 0);
});

test("Cloudflare rejects a string cursor instead of treating it as pagination end", async () => {
  const provider = new CloudflareBrowserRunProvider(
    "account", "secret",
    async () => Response.json({ success: true, result: { records: [page(rootUrl)], cursor: "10" } }),
  );
  await assert.rejects(provider.page("job-123"), /cursor/i);
});

test("Cloudflare passes a documented numeric cursor to the next results request", async () => {
  let requestedCursor: string | null = null;
  const provider = new CloudflareBrowserRunProvider(
    "account",
    "secret",
    async (input) => {
      requestedCursor = new URL(String(input)).searchParams.get("cursor");
      return Response.json({ success: true, result: { records: [page(`${rootUrl}guide/`)] } });
    },
  );
  const result = await provider.page("job-123", 10);
  assert.equal(requestedCursor, "10");
  assert.equal(result.cursor, undefined);
});

test("Cloudflare rejects response bodies over the byte cap even with a false Content-Length", async () => {
  const oversizedMarkdown = "x".repeat(4 * 1024 * 1024);
  const response = Response.json({
    success: true,
    result: { records: [page(rootUrl, oversizedMarkdown)] },
  }, { headers: { "Content-Length": "1" } });
  const provider = new CloudflareBrowserRunProvider("account", "secret", async () => response);
  await assert.rejects(provider.page("job-123"), /response.*byte limit/i);
});

test("Cloudflare accepts a response body exactly at the byte cap", async () => {
  const { MAX_PROVIDER_RESPONSE_BYTES } = await import("../src/phase1/limits.ts");
  const base = JSON.stringify({ success: true, result: { records: [page(rootUrl)] }, padding: "" });
  const paddingLength = MAX_PROVIDER_RESPONSE_BYTES - new TextEncoder().encode(base).byteLength;
  const exactBody = JSON.stringify({
    success: true,
    result: { records: [page(rootUrl)] },
    padding: "x".repeat(paddingLength),
  });
  assert.equal(new TextEncoder().encode(exactBody).byteLength, MAX_PROVIDER_RESPONSE_BYTES);
  const provider = new CloudflareBrowserRunProvider(
    "account", "secret",
    async () => new Response(exactBody, { headers: { "Content-Type": "application/json" } }),
  );
  assert.equal((await provider.page("job-123")).records.length, 1);
});

test("Cloudflare enforces a hard per-request deadline", async () => {
  let aborted = false;
  const provider = new CloudflareBrowserRunProvider(
    "account", "secret",
    async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, { once: true });
    }),
    undefined,
    undefined,
    15,
  );
  await assert.rejects(Promise.race([
    provider.poll("job-123"),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("test wait expired")), 100)),
  ]), /deadline/i);
  assert.equal(aborted, true);
});

test("Cloudflare deadline also covers a stalled response body", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"success":'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const provider = new CloudflareBrowserRunProvider(
    "account", "secret",
    async () => new Response(body),
    undefined,
    undefined,
    15,
  );
  await assert.rejects(Promise.race([
    provider.poll("job-123"),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("test wait expired")), 100)),
  ]), /deadline/i);
  assert.equal(cancelled, true);
});

test("Cloudflare rejects provider pages with too many records", async () => {
  const records = Array.from({ length: 21 }, (_, index) => page(`${rootUrl}p${index}/`));
  const provider = new CloudflareBrowserRunProvider(
    "account", "secret",
    async () => Response.json({ success: true, result: { records } }),
  );
  await assert.rejects(provider.page("job-123"), /record limit/i);
});

test("Cloudflare API does not retry an ambiguous POST", async () => {
  let calls = 0;
  let authorizationConsumes = 0;
  const provider = new CloudflareBrowserRunProvider("account", "secret", async () => {
    calls += 1;
    throw new Error("network failed after dispatch");
  }, { liveEnabled: true, planVerified: true, budgetVerified: true, networkSafetyVerified: true }, {
    consumeOnce: async () => { authorizationConsumes += 1; },
  });
  await assert.rejects(provider.submit({
    url: rootUrl,
    limit: 20,
    depth: 2,
    render: false,
    formats: ["markdown"],
    source: "links",
    crawlPurposes: ["search"],
    contentUse: "reference",
    options: { includeExternalLinks: false, includeSubdomains: false, includePatterns: ["https://opencode.ai/docs/**"] },
  }), /ambiguous outcome/i);
  assert.equal(calls, 1);
  await assert.rejects(provider.submit({
    url: rootUrl,
    limit: 20,
    depth: 2,
    render: false,
    formats: ["markdown"],
    source: "links",
    crawlPurposes: ["search"],
    contentUse: "reference",
    options: { includeExternalLinks: false, includeSubdomains: false, includePatterns: ["https://opencode.ai/docs/**"] },
  }), /one live crawl/i);
  assert.equal(authorizationConsumes, 1);
});

test("submission is blocked before HTTP when consume-once authorization fails", async () => {
  let calls = 0;
  const provider = new CloudflareBrowserRunProvider(
    "account",
    "secret",
    async () => {
      calls += 1;
      return Response.json({ success: true, result: "unexpected" });
    },
    { liveEnabled: true, planVerified: true, budgetVerified: true, networkSafetyVerified: true },
    { consumeOnce: async () => { throw new Error("receipt unavailable"); } },
  );
  await assert.rejects(provider.submit({
    url: rootUrl,
    limit: 20,
    depth: 2,
    render: false,
    formats: ["markdown"],
    source: "links",
    crawlPurposes: ["search"],
    contentUse: "reference",
    options: { includeExternalLinks: false, includeSubdomains: false, includePatterns: ["https://opencode.ai/docs/**"] },
  }), /receipt unavailable/i);
  assert.equal(calls, 0);
});

test("a separate process cannot consume an already consumed crawl authorization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scribe-consume-once-"));
  const receiptPath = join(directory, "crawl-consumed.json");
  try {
    const moduleUrl = pathToFileURL(join(process.cwd(), "src/phase1/file-authorization.ts")).href;
    const script = [
      `import { FileConsumeOnceAuthorization } from ${JSON.stringify(moduleUrl)};`,
      "try { await new FileConsumeOnceAuthorization(process.argv[1]).consumeOnce(); process.exitCode = 0; }",
      "catch { process.exitCode = 17; }",
    ].join("\n");
    const run = () => new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, receiptPath]);
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? -1));
    });
    const outcomes = await Promise.all([run(), run()]);
    assert.deepEqual(outcomes.sort(), [0, 17]);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.equal(receipt.state, "consumed");
    assert.equal(await run(), 17);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a corrupt pre-existing consume-once record permanently blocks submission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scribe-corrupt-consume-"));
  const receiptPath = join(directory, "crawl-consumed.json");
  try {
    await writeFile(receiptPath, "{broken", { flag: "wx" });
    const { FileConsumeOnceAuthorization } = await import("../src/phase1/file-authorization.ts");
    const permit = new FileConsumeOnceAuthorization(receiptPath);
    await assert.rejects(permit.consumeOnce(), /already consumed|invalid|unavailable/i);
    assert.equal(await readFile(receiptPath, "utf8"), "{broken");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bundle manifest and SHA256SUMS verify exact generated files", async () => {
  const bundle = await buildBundle(input);
  assert.equal(await verifyBundle(bundle.files), true);
  const manifest = JSON.parse(new TextDecoder().decode(bundle.files.get("manifest.json")));
  assert.equal(manifest.documents[0].source_url, rootUrl);
  assert.equal(manifest.documents[0].final_url, rootUrl);
  assert.equal(manifest.documents[0].fetched_at, input.createdAt);
  assert.equal(manifest.documents[0].size_bytes, new TextEncoder().encode("# Docs\n").byteLength);
  assert.equal(manifest.documents[0].content_sha256, createHash("sha256").update("# Docs\n").digest("hex"));
  assert.equal(manifest.provider.name, "fixture");
  assert.equal(manifest.snapshot_id, input.snapshotIdentity);
  assert.equal(manifest.collection.scope, input.scope);
  assert.deepEqual(manifest.collection.crawl_purposes, ["search"]);
  assert.equal(manifest.collection.content_use, "reference");
  assert.equal(manifest.coverage.status, "complete_within_declared_scope");
  assert.equal(manifest.coverage.provider_reported_count, 1);
  assert.equal(manifest.coverage.received_count, 1);
  assert.equal(manifest.coverage.successful_count, 1);
  for (const path of ["manifest.json", "SHA256SUMS", "README.md", "combined.md", "changes.json"]) {
    assert.equal(bundle.files.has(path), true);
  }
  const corrupted = new Map(bundle.files);
  corrupted.set("documents/tampered.md", new TextEncoder().encode("changed"));
  assert.equal(await verifyBundle(corrupted), false);
});

test("GitHub source provenance and unchanged LICENSE are covered by Bundle integrity", async () => {
  const licenseBytes = new TextEncoder().encode("MIT License\nCopyright (c) 2025 opencode\n");
  const bundle = await buildBundle({
    ...input,
    provider: "github-document",
    sourceMetadata: {
      provider: "github-document",
      repository_url: "https://github.com/anomalyco/opencode",
      commit_sha: "1564bd56ea7e733e98f5a017aa9eb63d92e9f472",
      source_paths: ["services/site/src/docs/content/index.mdx"],
      license: {
        identity: "MIT",
        source_path: "LICENSE",
        source_url: "https://raw.githubusercontent.com/anomalyco/opencode/pinned/LICENSE",
        sha256: createHash("sha256").update(licenseBytes).digest("hex"),
        git_blob_sha1: "e".repeat(40),
      },
      acquired_at: input.createdAt,
      success_count: 1,
      failure_count: 0,
      failed_files: [],
      conversion_warnings: [],
      coverage: "complete",
    },
    records: [{
      ...input.records[0]!,
      sourcePath: "services/site/src/docs/content/index.mdx",
      originalSha256: "a".repeat(64),
      convertedSha256: "b".repeat(64),
      gitBlobSha1: "c".repeat(40),
    }],
    supplementalFiles: new Map([["licenses/opencode-MIT.txt", licenseBytes]]),
  });
  const manifest = JSON.parse(new TextDecoder().decode(bundle.files.get("manifest.json")));
  const sums = new TextDecoder().decode(bundle.files.get("SHA256SUMS"));

  assert.equal(new TextDecoder().decode(bundle.files.get("licenses/opencode-MIT.txt")), new TextDecoder().decode(licenseBytes));
  assert.match(sums, new RegExp(`  licenses/opencode-MIT\\.txt\\n`));
  assert.equal(manifest.source_metadata.provider, "github-document");
  assert.equal(manifest.source_metadata.repository_url, "https://github.com/anomalyco/opencode");
  assert.equal(manifest.source_metadata.commit_sha, "1564bd56ea7e733e98f5a017aa9eb63d92e9f472");
  assert.equal(manifest.source_metadata.license.sha256, createHash("sha256").update(licenseBytes).digest("hex"));
  assert.equal(manifest.source_metadata.license.git_blob_sha1, "e".repeat(40));
  assert.equal(manifest.documents[0].source_path, "services/site/src/docs/content/index.mdx");
  assert.equal(manifest.documents[0].original_sha256, "a".repeat(64));
  assert.equal(manifest.documents[0].converted_sha256, "b".repeat(64));
  assert.equal(manifest.documents[0].git_blob_sha1, "c".repeat(40));
  assert.equal(await verifyBundle(bundle.files), true);
  const corrupted = new Map(bundle.files);
  corrupted.set("licenses/opencode-MIT.txt", new TextEncoder().encode("replaced"));
  assert.equal(await verifyBundle(corrupted), false);
});

test("bundle rejects missing coverage instead of asserting completeness", async () => {
  const { coverage: _coverage, ...withoutCoverage } = input;
  await assert.rejects(buildBundle(withoutCoverage as BundleInput), /coverage/i);
});

test("bundle rejects complete coverage whose successful count differs from documents", async () => {
  await assert.rejects(buildBundle({
    ...input,
    coverage: { ...input.coverage!, successfulCount: 2 },
  }), /coverage.*count|count.*coverage/i);
});

test("bundle rejects negative or malformed coverage counts", async () => {
  await assert.rejects(buildBundle({
    ...input,
    coverage: {
      ...input.coverage!,
      receivedCount: -1,
      providerReportedCount: -1,
    },
  }), /coverage.*count/i);
});

test("bundle rejects oversized coverage metadata before serializing the manifest", async () => {
  await assert.rejects(buildBundle({
    ...input,
    coverage: { ...input.coverage!, explanation: "x".repeat(2 * 1024 * 1024) },
  }), /coverage.*string limit/i);
});

test("bundle rejects Markdown above the pre-encoding byte cap", async () => {
  await assert.rejects(buildBundle({
    ...input,
    records: [{ sourceUrl: rootUrl, finalUrl: rootUrl, markdown: "x".repeat(256 * 1024 + 1) }],
  }), /markdown.*byte limit/i);
});

test("bundle accepts a document exactly at the Markdown byte cap", async () => {
  const { MAX_MARKDOWN_PAGE_BYTES } = await import("../src/phase1/limits.ts");
  const bundle = await buildBundle({
    ...input,
    records: [{
      sourceUrl: rootUrl,
      finalUrl: rootUrl,
      markdown: "x".repeat(MAX_MARKDOWN_PAGE_BYTES),
    }],
  });
  assert.equal(await verifyBundle(bundle.files), true);
});

test("collection stops when total Markdown bytes exceed the aggregate limit", async () => {
  const provider: CrawlProvider = {
    submit: async () => "large-collection",
    poll: async () => ({ status: "completed" }),
    page: async () => ({
      records: Array.from({ length: 9 }, (_, index) =>
        page(`${rootUrl}p${index}/`, String.fromCharCode(97 + index).repeat(250 * 1024))),
    }),
  };
  await assert.rejects(acquirePages(provider, rootUrl, 20, { maxPolls: 1 }), /collection.*byte limit/i);
});

test("ZIP round trip preserves bytes and rejects traversal, absolute, and duplicate paths", async () => {
  const bundle = await buildBundle(input);
  const zip = await createStoredZip(bundle.files);
  const entries = readStoredZip(zip);
  assert.equal(entries.size, bundle.files.size);
  for (const [path, bytes] of bundle.files) assert.deepEqual(entries.get(path), bytes);
  await assert.rejects(createStoredZip(new Map([["../escape.md", new Uint8Array()]])), /unsafe/i);
  await assert.rejects(createStoredZip(new Map([["/absolute.md", new Uint8Array()]])), /unsafe/i);
  const duplicate = await createStoredZip(new Map([
    ["documents/a.md", new Uint8Array([7])],
    ["documents/b.md", new Uint8Array([8])],
  ]));
  const duplicateNameZip = duplicateLocalName(duplicate);
  assert.throws(() => readStoredZip(duplicateNameZip), /duplicate/i);
});

test("download handler denies absent Access identity and returns authenticated private bytes", async () => {
  const zip = new Uint8Array([1, 2, 3, 4]);
  const env: DownloadEnv = {
    BUNDLE: { get: async (key) => key === "phase1/bundle.zip" ? { body: new Response(zip).body } : null },
    ALLOWED_EMAIL: "owner@example.com",
  };
  const handler = createDownloadHandler();
  const request = new Request("https://scribe.invalid/download/bundle.zip");
  const denied = await handler(request, env, {});
  assert.equal(denied.status, 401);
  const wrongOwner = await handler(request, env, {
    access: { getIdentity: async () => ({ email: "other@example.com" }) },
  });
  assert.equal(wrongOwner.status, 403);
  const allowed = await handler(request, env, {
    access: { getIdentity: async () => ({ email: "owner@example.com" }) },
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(new Uint8Array(await allowed.arrayBuffer()), zip);
});

test("live crawl is blocked unless explicit preflight authorization is supplied", async () => {
  const { isLiveCrawlAuthorized } = await import("../src/phase1/preflight.ts");
  assert.equal(isLiveCrawlAuthorized({ liveEnabled: false, planVerified: true, budgetVerified: true, networkSafetyVerified: true }), false);
  assert.equal(isLiveCrawlAuthorized({ liveEnabled: true, planVerified: false, budgetVerified: true, networkSafetyVerified: true }), false);
  assert.equal(isLiveCrawlAuthorized({ liveEnabled: true, planVerified: true, budgetVerified: true, networkSafetyVerified: true }), true);
});

function duplicateLocalName(zip: Uint8Array): Uint8Array {
  const copy = zip.slice();
  const view = new DataView(copy.buffer);
  const decoder = new TextDecoder();
  let offset = 0;
  const localNames: number[] = [];
  while (view.getUint32(offset, true) === 0x04034b50) {
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const size = view.getUint32(offset + 22, true);
    localNames.push(nameStart);
    offset = dataStart + size;
  }
  const firstName = decoder.decode(copy.subarray(localNames[0], localNames[0] + "documents/a.md".length));
  const secondNameStart = localNames[1];
  copy.set(new TextEncoder().encode(firstName), secondNameStart);
  return copy;
}
