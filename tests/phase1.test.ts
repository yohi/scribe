import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildBundle, verifyBundle, type BundleInput } from "../src/phase1/bundle.ts";
import { acquirePages, collectCrawl, type CrawlProvider, type CrawlRecord } from "../src/phase1/crawl.ts";
import { createDownloadHandler, type DownloadEnv } from "../src/phase1/download.ts";
import { CloudflareBrowserRunProvider } from "../src/phase1/cloudflare-provider.ts";
import { FixtureProvider } from "../src/phase1/fixture-provider.ts";
import { createStoredZip, readStoredZip } from "../src/phase1/zip.ts";
import { normalizeMarkdown, validateScopedUrl } from "../src/phase1/url.ts";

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
    { records: [page(rootUrl)], cursor: "opaque-a", total: 2 },
    { records: [page(`${rootUrl}guide/`)], total: 2 },
  ]);
  const result = await acquirePages(provider, rootUrl, 2, { maxPolls: 1 });
  assert.equal(result.pages.length, 2);
  assert.equal(result.coverage.paginationComplete, true);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.limitHit, true);
});

test("failed pages and reaching the page limit never report full coverage", async () => {
  const failed = await collectCrawl([page(rootUrl, ""), {
    ...page(`${rootUrl}reference/`),
    status: "errored",
    outcome: "page_error",
  }], { rootUrl, pageLimit: 20, paginationComplete: true });
  assert.equal(failed.coverage.status, "partial");
  assert.equal(failed.failures.length, 1);

  const capped = await collectCrawl([page(rootUrl), page(`${rootUrl}guide/`)], {
    rootUrl, pageLimit: 2, paginationComplete: false, limitHit: true,
  });
  assert.equal(capped.coverage.status, "partial");
  assert.equal(capped.coverage.limitHit, true);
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
    page: async () => ({ records: [page(rootUrl)], cursor: "repeat" }),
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
  }, { liveEnabled: true, planVerified: true, budgetVerified: true, networkSafetyVerified: true });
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

test("Cloudflare API does not retry an ambiguous POST", async () => {
  let calls = 0;
  const provider = new CloudflareBrowserRunProvider("account", "secret", async () => {
    calls += 1;
    throw new Error("network failed after dispatch");
  }, { liveEnabled: true, planVerified: true, budgetVerified: true, networkSafetyVerified: true });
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
  for (const path of ["manifest.json", "SHA256SUMS", "README.md", "combined.md", "changes.json"]) {
    assert.equal(bundle.files.has(path), true);
  }
  const corrupted = new Map(bundle.files);
  corrupted.set("documents/tampered.md", new TextEncoder().encode("changed"));
  assert.equal(await verifyBundle(corrupted), false);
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
