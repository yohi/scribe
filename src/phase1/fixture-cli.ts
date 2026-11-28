import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildBundle, verifyBundle } from "./bundle.ts";
import { acquirePages } from "./crawl.ts";
import { FixtureProvider } from "./fixture-provider.ts";
import { createStoredZip, readStoredZip } from "./zip.ts";

const sourceUrl = "https://opencode.ai/docs/";
const fixtureBytes = await readFile("fixtures/crawl-pages.json");
const records = JSON.parse(fixtureBytes.toString("utf8"));
const provider = FixtureProvider.fromRecords(records);
const result = await acquirePages(provider, sourceUrl, 20, { maxPolls: 1 });
const bundle = await buildBundle({
  sourceUrl,
  scope: `${sourceUrl}**`,
  createdAt: "2026-11-29T00:00:00.000Z",
  provider: provider.name ?? "fixture",
  snapshotIdentity: `fixture-${createHash("sha256").update(fixtureBytes).digest("hex").slice(0, 16)}`,
  pageLimit: 20,
  records: result.pages,
  warnings: [],
  failures: result.failures,
  coverage: result.coverage,
});
if (!await verifyBundle(bundle.files)) throw new Error("generated fixture bundle failed SHA256SUMS verification");
const zip = await createStoredZip(bundle.files);
const unpacked = readStoredZip(zip);
if (unpacked.size !== bundle.files.size) throw new Error("generated ZIP failed round-trip verification");
for (const [path, bytes] of bundle.files) {
  const other = unpacked.get(path);
  if (!other || !equalBytes(bytes, other)) throw new Error(`ZIP round-trip mismatch: ${path}`);
}

const outputDir = resolve(process.argv[2] ?? "phase1-artifacts");
await mkdir(outputDir, { recursive: false });
for (const [path, bytes] of bundle.files) {
  const destination = resolve(outputDir, path);
  await mkdir(resolve(destination, ".."), { recursive: true });
  await writeFile(destination, bytes, { flag: "wx" });
}
await writeFile(resolve(outputDir, "bundle.zip"), zip, { flag: "wx" });
console.log(JSON.stringify({
  provider: "fixture",
  pages: result.pages.length,
  coverage: result.coverage.status,
  directory: outputDir,
  bundle_size_bytes: bundle.sizeBytes,
  bundle_sha256: bundle.sha256,
  zip_size_bytes: zip.byteLength,
  zip_sha256: createHash("sha256").update(zip).digest("hex"),
  integrity: "verified",
  live_crawl: "not_run",
}, null, 2));

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}
