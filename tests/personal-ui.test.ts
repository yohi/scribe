import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPersonalWorker } from "../workers/personal/src/index.ts";
import { APP_HTML } from "../workers/personal/src/app.ts";

const environment = {
  ACCESS_ISSUER: "https://team.cloudflareaccess.com",
  ACCESS_AUDIENCE: "personal-audience",
  OWNER_IDENTITY: "owner@example.com",
  NEON_FUNCTION_ORIGIN: "https://branch.neon.tech",
  NEON_SERVICE_TOKEN: "service-secret",
};

function workerRequest(path = "/"): Request {
  return new Request(`https://personal.example${path}`, {
    headers: { "cf-access-jwt-assertion": "valid-test-token" },
  });
}

function createWorker() {
  return createPersonalWorker({
    verify: async () => ({ email: environment.OWNER_IDENTITY }),
    fetcher: async () => Response.json({}),
  });
}

async function getApp() {
  const worker = createWorker();
  const htmlResponse = await worker.fetch(workerRequest(), environment);
  const scriptResponse = await worker.fetch(workerRequest("/app.js"), environment);
  return {
    html: await htmlResponse.text(),
    script: await scriptResponse.text(),
    csp: htmlResponse.headers.get("content-security-policy"),
  };
}

test("source form captures repository branch path and limit", async () => {
  const { html } = await getApp();
  for (const field of ["displayName", "owner", "repository", "ref", "paths", "maxDocuments"]) {
    assert.match(html, new RegExp(`name="${field}"`));
  }
  assert.match(html, /Add source/);
  assert.match(html, /name="maxDocuments" type="number" required min="1" max="5" value="5"/);
});

test("registration shows permission as pending", async () => {
  const { html, script } = await getApp();
  assert.match(script, /Permission is pending/);
  assert.match(script, /Grant permission/);
  assert.match(script, /Revoke permission/);
  assert.match(script, /window\.confirm/);
  assert.match(script, /expectedConfigRevision: source\.configRevision/);
  assert.match(script, /expectedCompatibilityFingerprint: source\.compatibilityFingerprint/);
  assert.match(script, /expectedConfigRevision: current\.configRevision/);
  assert.match(html, /Granting permission confirms/);
});

test("job and failure reason are visible", async () => {
  const { script } = await getApp();
  assert.match(script, /Manual refresh/);
  assert.match(script, /job\.status/);
  assert.match(script, /job\.failureReason/);
  assert.match(script, /body\.jobId/);
  assert.match(script, /showJob\(error\.jobId\)/);
});

test("unknown publication outcome is distinguished and directs Owner to existing Job status", async () => {
  const { script } = await getApp();

  assert.match(script, /error\.code = body\.error/);
  assert.match(script, /error\.code === "publication_state_unknown"/);
  assert.match(script, /Check existing Job/);
  assert.match(script, /status before retrying; no retry was started/);
  assert.match(script, /if \(error\.jobId\) await showJob\(error\.jobId\)/);
});

test("snapshot documents and download formats are linked", async () => {
  const { script } = await getApp();
  assert.match(script, /"Combined Markdown", "combined"/);
  assert.match(script, /"Manifest", "manifest"/);
  assert.match(script, /"ZIP archive", "zip"/);
  assert.match(script, /"\/artifacts\/" \+ format/);
  assert.match(script, /"\/documents"/);
  assert.match(script, /"\/documents\/" \+ encodeURIComponent\(document\.id\)/);
});

test("untrusted Markdown is never inserted as HTML", async () => {
  const worker = createWorker();
  const { html, script, csp } = await getApp();
  const asset = await readFile(new URL("../workers/personal/src/app.html", import.meta.url), "utf8");
  assert.equal(asset, APP_HTML);
  assert.match(csp ?? "", /script-src 'self'/);
  assert.match(script, /node\("pre"\)/);
  assert.match(script, /\.textContent\s*=/);
  assert.doesNotMatch(script, /\.innerHTML\s*=/);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.equal((await worker.fetch(workerRequest("/app.js"), environment)).status, 200);
});
