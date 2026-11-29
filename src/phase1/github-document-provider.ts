import { createHash } from "node:crypto";
import { isPublicAddress, sameAddress } from "./guarded-http-provider.ts";
import type {
  GuardedHttpRequestOptions,
  GuardedHttpResponse,
  GuardedHttpTransport,
} from "./guarded-http-provider.ts";
import { MAX_MARKDOWN_PAGE_BYTES, MAX_MARKDOWN_TOTAL_BYTES, PROVIDER_REQUEST_DEADLINE_MS } from "./limits.ts";

export const GITHUB_DOCUMENT_PROVIDER = "github-document";
export const GITHUB_DOCUMENT_REPOSITORY = "anomalyco/opencode";
export const GITHUB_DOCUMENT_REPOSITORY_URL = "https://github.com/anomalyco/opencode";
export const GITHUB_DOCUMENT_COMMIT = "1564bd56ea7e733e98f5a017aa9eb63d92e9f472";
export const GITHUB_RAW_HOST = "raw.githubusercontent.com";
export const GITHUB_LICENSE_PATH = "LICENSE";
export const GITHUB_LICENSE_SHA256 = "625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b";
const GITHUB_LICENSE_SIZE_BYTES = 1065;
export const GITHUB_DOCUMENT_PATHS = [
  "services/site/src/docs/content/index.mdx",
  "services/site/src/docs/content/agents.mdx",
  "services/site/src/docs/content/commands.mdx",
  "services/site/src/docs/content/config.mdx",
  "services/site/src/docs/content/mcp-servers.mdx",
] as const;
export const GITHUB_DOCUMENT_MAX_HTTP_REQUESTS = 7;
export const GITHUB_DOCUMENT_SOURCE_IDENTITY =
  `${GITHUB_DOCUMENT_PROVIDER}://${GITHUB_DOCUMENT_REPOSITORY}@${GITHUB_DOCUMENT_COMMIT}/` +
  `${GITHUB_DOCUMENT_PATHS.join(",")};license=${GITHUB_LICENSE_PATH}`;

const LICENSE_MAX_BYTES = MAX_MARKDOWN_PAGE_BYTES;
const DOCUMENT_MAX_BYTES = MAX_MARKDOWN_PAGE_BYTES;
const JOB_TIMEOUT_MS = 2 * 60 * 1_000;
const RAW_ROOT = `https://${GITHUB_RAW_HOST}/${GITHUB_DOCUMENT_REPOSITORY}/${GITHUB_DOCUMENT_COMMIT}/`;
const encoder = new TextEncoder();

export interface GitHubDocumentTransport extends GuardedHttpTransport {}

export interface GitHubDocumentProviderOptions {
  transport: GitHubDocumentTransport;
  reserveHttpsRequest: () => Promise<unknown>;
  requestDeadlineMs?: number;
}

export interface GitHubSourceFile {
  path: string;
  sourceUrl: string;
  sourceBytes: Uint8Array;
  originalSha256: string;
  gitBlobSha1: string;
  markdown: string;
  convertedSha256: string;
}

export interface GitHubLicenseFile {
  path: typeof GITHUB_LICENSE_PATH;
  sourceUrl: string;
  content: string;
  sourceBytes: Uint8Array;
  sha256: string;
  gitBlobSha1: string;
}

export interface GitHubDocumentSourceResult {
  provider: typeof GITHUB_DOCUMENT_PROVIDER;
  repository: typeof GITHUB_DOCUMENT_REPOSITORY;
  repositoryUrl: typeof GITHUB_DOCUMENT_REPOSITORY_URL;
  commit: typeof GITHUB_DOCUMENT_COMMIT;
  sourceIdentity: typeof GITHUB_DOCUMENT_SOURCE_IDENTITY;
  license: GitHubLicenseFile;
  documents: GitHubSourceFile[];
  failures: Array<{ path: string; reason: string }>;
  warnings: string[];
  requestCount: number;
  coverage: "complete" | "partial";
}

export function isAllowedGitHubDocumentUrl(value: string): boolean {
  return value === sourceUrl(GITHUB_LICENSE_PATH) ||
    GITHUB_DOCUMENT_PATHS.some((path) => value === sourceUrl(path));
}

export function createGitHubDocumentProvider(options: GitHubDocumentProviderOptions) {
  if (!options || !options.transport || typeof options.reserveHttpsRequest !== "function") {
    throw new Error("GitHub document provider requires a guarded transport and persistent budget");
  }
  const requestDeadlineMs = options.requestDeadlineMs ?? PROVIDER_REQUEST_DEADLINE_MS;
  if (!Number.isInteger(requestDeadlineMs) || requestDeadlineMs < 1 ||
    requestDeadlineMs > PROVIDER_REQUEST_DEADLINE_MS) {
    throw new Error(`GitHub request deadline must be between 1 and ${PROVIDER_REQUEST_DEADLINE_MS} ms`);
  }
  let attempted = false;
  let requestCount = 0;

  return {
    async acquire(): Promise<GitHubDocumentSourceResult> {
      if (attempted) throw new Error("GitHub document acquisition is one-shot");
      attempted = true;
      const startedAt = Date.now();
      const licenseUrl = sourceUrl(GITHUB_LICENSE_PATH);
      const licenseBytes = await fetchFixedFile(
        options,
        licenseUrl,
        LICENSE_MAX_BYTES,
        requestDeadlineMs,
        () => { requestCount += 1; },
        () => requestCount,
        startedAt,
      );
      assertApprovedGitHubLicense(licenseBytes);
      const licenseContent = decodeUtf8(licenseBytes);
      const license: GitHubLicenseFile = {
        path: GITHUB_LICENSE_PATH,
        sourceUrl: licenseUrl,
        content: licenseContent,
        sourceBytes: licenseBytes,
        sha256: sha256(licenseBytes),
        gitBlobSha1: gitBlobSha1(licenseBytes),
      };

      const documents: GitHubSourceFile[] = [];
      const warnings: string[] = [];
      let totalBytes = 0;
      for (const path of GITHUB_DOCUMENT_PATHS) {
        const url = sourceUrl(path);
        const bytes = await fetchFixedFile(
          options,
          url,
          DOCUMENT_MAX_BYTES,
          requestDeadlineMs,
          () => { requestCount += 1; },
          () => requestCount,
          startedAt,
        );
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_MARKDOWN_TOTAL_BYTES) {
          throw new Error("GitHub document collection exceeded the total byte limit");
        }
        const source = decodeUtf8(bytes);
        if (!source.trim()) {
          throw new Error(`GitHub document ${path} is empty`);
        }
        assertNoConflictingRightsNotice(path, source);
        const markdown = source.replace(/\r\n?/g, "\n");
        if (hasMdxOnlySyntax(source)) {
          warnings.push(`${path}: MDX syntax retained verbatim as inert text; it was not evaluated.`);
        }
        const markdownBytes = encoder.encode(markdown);
        documents.push({
          path,
          sourceUrl: url,
          sourceBytes: bytes,
          originalSha256: sha256(bytes),
          gitBlobSha1: gitBlobSha1(bytes),
          markdown,
          convertedSha256: sha256(markdownBytes),
        });
      }
      return {
        provider: GITHUB_DOCUMENT_PROVIDER,
        repository: GITHUB_DOCUMENT_REPOSITORY,
        repositoryUrl: GITHUB_DOCUMENT_REPOSITORY_URL,
        commit: GITHUB_DOCUMENT_COMMIT,
        sourceIdentity: GITHUB_DOCUMENT_SOURCE_IDENTITY,
        license,
        documents,
        failures: [],
        warnings,
        requestCount,
        coverage: documents.length === GITHUB_DOCUMENT_PATHS.length ? "complete" : "partial",
      };
    },
  };
}

async function fetchFixedFile(
  options: GitHubDocumentProviderOptions,
  urlValue: string,
  maxBytes: number,
  requestDeadlineMs: number,
  onRequestReserved: () => void,
  getRequestCount: () => number,
  jobStartedAt: number,
): Promise<Uint8Array> {
  if (!isAllowedGitHubDocumentUrl(urlValue)) throw new Error("GitHub URL is outside the fixed file allowlist");
  if (getRequestCount() >= GITHUB_DOCUMENT_MAX_HTTP_REQUESTS) {
    throw new Error("GitHub HTTPS request ceiling reached");
  }
  assertJobDeadline(jobStartedAt);
  await options.reserveHttpsRequest();
  onRequestReserved();
  const url = new URL(urlValue);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestDeadlineMs);
  try {
    const addresses = await withAbort(options.transport.resolve(url.hostname), controller.signal);
    if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some((address) => !isPublicAddress(address))) {
      throw new Error("GitHub destination resolved to a non-public or invalid address");
    }
    const pinnedAddress = addresses[0]!;
    const response = await withAbort(options.transport.request(url, {
      pinnedAddress,
      maxBytes,
      signal: controller.signal,
    } satisfies GuardedHttpRequestOptions), controller.signal);
    assertSafeResponse(response, pinnedAddress, maxBytes);
    return new Uint8Array(response.body);
  } finally {
    clearTimeout(timer);
    if (!controller.signal.aborted) controller.abort();
  }
}

function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("GitHub source request deadline exceeded"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("GitHub source request deadline exceeded"));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function assertSafeResponse(
  response: GuardedHttpResponse,
  pinnedAddress: string,
  maxBytes: number,
): void {
  if (response.status >= 300 && response.status < 400) {
    throw new Error("GitHub redirects are prohibited; no redirect was followed");
  }
  if (response.status !== 200) throw new Error(`GitHub source returned HTTP ${response.status}`);
  if (!response.tlsAuthorized || !sameAddress(response.remoteAddress, pinnedAddress)) {
    throw new Error("GitHub TLS or connected peer verification failed");
  }
  if (!(response.body instanceof Uint8Array) || response.body.byteLength > maxBytes) {
    throw new Error("GitHub source response exceeded its byte limit");
  }
  const contentType = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "text/plain" && contentType !== "text/markdown") {
    throw new Error("GitHub source returned an unexpected content type");
  }
}

export function assertApprovedGitHubLicense(bytes: Uint8Array, recordedSha256?: string): void {
  const digest = bytes instanceof Uint8Array ? sha256(bytes) : "";
  if (!(bytes instanceof Uint8Array) ||
    bytes.byteLength !== GITHUB_LICENSE_SIZE_BYTES ||
    digest !== GITHUB_LICENSE_SHA256 ||
    (recordedSha256 !== undefined && recordedSha256 !== digest)) {
    throw new Error("fixed GitHub LICENSE does not match the approved SHA-256 identity");
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("GitHub source is not valid UTF-8 text");
  }
  if (value.includes("\0")) throw new Error("GitHub source contains a NUL byte");
  return value;
}

function hasMdxOnlySyntax(source: string): boolean {
  return /^(?:import|export)\s/m.test(source) || /<\/?[A-Z][\w.]*(?:\s|\/?>)/m.test(source);
}

function assertNoConflictingRightsNotice(path: string, source: string): void {
  const frontmatter = extractFrontmatter(source);
  const declaredLicense = /^(?:license|spdx-license-identifier)\s*:\s*["']?([^"'\r\n]+)/im.exec(frontmatter)?.[1]?.trim();
  const spdxNotice = /SPDX-License-Identifier\s*:\s*([A-Za-z0-9.+-]+)/i.exec(source)?.[1];
  const copyrightLines = source.split(/\r?\n/).slice(0, 30).filter((line) => /\bcopyright\b/i.test(line));
  if ((declaredLicense && !/^MIT(?: License)?$/i.test(declaredLicense)) ||
    (spdxNotice && !/^MIT(?: License)?$/i.test(spdxNotice)) ||
    /all rights reserved|third[- ]party (?:content|material|license)/i.test(source) ||
    copyrightLines.some((line) => !/opencode/i.test(line))) {
    throw new Error(`${path}: explicit conflicting or third-party rights notice; acquisition stopped`);
  }
}

function extractFrontmatter(source: string): string {
  const lines = source.split(/\r?\n/);
  const opening = lines[0];
  if (!opening?.startsWith("---") || opening.slice(3).trim()) return "";
  const closingIndex = lines.indexOf("---", 1);
  return closingIndex < 0 ? "" : lines.slice(1, closingIndex).join("\n");
}

function sourceUrl(path: string): string {
  return `${RAW_ROOT}${path}`;
}

function assertJobDeadline(startedAt: number): void {
  if (Date.now() - startedAt >= JOB_TIMEOUT_MS) throw new Error("GitHub document job deadline exceeded");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function gitBlobSha1(bytes: Uint8Array): string {
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  return createHash("sha1").update(header).update(bytes).digest("hex");
}
